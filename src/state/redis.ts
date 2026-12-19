// Shared state in Redis, for running more than one replica. Every replica then
// sees the same cached answers, the same rate-limit clock and circuit breaker
// per system, the same proposals and projects, and the same project events.
//
// Rate-limit slots and breaker state are changed by Lua scripts, so each change
// is one atomic step, timed by Redis's own clock (replica clocks may differ).
//
// Every store here throws when Redis can't be reached or doesn't answer in
// time (500 ms). The service never uses them bare: fallback.ts puts a memory
// backup behind each one, so a missing Redis slows nothing down and breaks
// nothing but writes. The client keeps reconnecting by itself.
import { createClient } from '@redis/client';
import { type CachePolicy, type CacheStore, lifetime } from '../lib/cache.ts';
import type { Admission, BreakerOptions, BreakerState, BreakerStore } from '../lib/circuit-breaker.ts';
import type { SlotClock } from '../lib/rate-limiter.ts';
import { applyChange, type ItemChanges, type Project, type ProjectStore, type UpdateResult } from '../projects.ts';
import type { EventBus, KeyValueStore, ProjectEvent, SharedState } from './types.ts';

type Client = ReturnType<typeof createClient>;

export interface RedisStateOptions {
  url: string;
  prefix?: string; // for every key and channel: lets several services (or test runs) share one Redis
  connectTimeoutMs?: number; // how long start-up waits for a Redis that is slow to answer
  commandTimeoutMs?: number;
  onError?: (message: string, err: unknown) => void;
}

export interface RedisState extends SharedState {
  readonly kind: 'redis';
  readySince(): number; // when the connection was last (re)established
}

// Redis's clock in ms, so every replica reads the same time.
const NOW = `local t = redis.call('TIME') local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)`;

// KEYS[1] start of the next free slot. ARGV: interval ms, most ms the caller can wait.
// Returns the wait before the slot, or -1 if it starts too late.
const RESERVE = `${NOW}
local nextSlot = tonumber(redis.call('GET', KEYS[1]) or '0')
local start = math.max(now, nextSlot)
if start - now > tonumber(ARGV[2]) then return -1 end
local after = math.ceil(start + tonumber(ARGV[1]))
redis.call('SET', KEYS[1], string.format('%.0f', after), 'PX', string.format('%.0f', after - now + 1000))
return start - now`;

// KEYS[1] start of the next free slot. ARGV: ms to send nothing.
const PAUSE = `${NOW}
local resume = now + tonumber(ARGV[1])
if resume > tonumber(redis.call('GET', KEYS[1]) or '0') then
  redis.call('SET', KEYS[1], string.format('%.0f', resume), 'PX', string.format('%.0f', tonumber(ARGV[1]) + 1000))
end
return 1`;

// KEYS[1] hash {failures, openedAt}, KEYS[2] the trial-call lease. ARGV: open ms.
// Returns {allowed 0/1, trial 0/1 or ms to wait}.
const ADMIT = `${NOW}
local openedAt = tonumber(redis.call('HGET', KEYS[1], 'openedAt') or '-1')
if openedAt < 0 then return {1, 0} end
local openMs = tonumber(ARGV[1])
if now - openedAt < openMs then return {0, openedAt + openMs - now} end
if redis.call('SET', KEYS[2], '1', 'NX', 'PX', ARGV[1]) then return {1, 1} end
return {0, math.max(0, redis.call('PTTL', KEYS[2]))}`;

// KEYS as ADMIT. ARGV: trial '1'/'0', failure threshold.
const FAILED = `${NOW}
local failures = redis.call('HINCRBY', KEYS[1], 'failures', 1)
if ARGV[1] == '1' or failures >= tonumber(ARGV[2]) then
  redis.call('HSET', KEYS[1], 'openedAt', string.format('%.0f', now))
end
redis.call('PEXPIRE', KEYS[1], 86400000)
if ARGV[1] == '1' then redis.call('DEL', KEYS[2]) end
return failures`;

// KEYS as ADMIT. ARGV: open ms.
const STATE = `${NOW}
local openedAt = tonumber(redis.call('HGET', KEYS[1], 'openedAt') or '-1')
if openedAt < 0 then return 'closed' end
if now - openedAt >= tonumber(ARGV[1]) then return 'half_open' end
return 'open'`;

// KEYS[1] a value. ARGV: the value it must still have, the new value.
const COMPARE_AND_SET = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1`;

const ms = (n: number) => String(Math.max(0, Math.ceil(n)));

class RedisCacheStore<T> implements CacheStore<T> {
  readonly #client: Client;
  readonly #prefix: string;
  readonly #policy: CachePolicy;

  constructor(client: Client, prefix: string, policy: CachePolicy) {
    this.#client = client;
    this.#prefix = prefix;
    this.#policy = policy;
  }

  async get(key: string) {
    const raw = await this.#client.get(this.#prefix + key);
    if (!raw) return undefined;
    const entry = JSON.parse(raw) as { value: T; storedAt: number; freshUntil: number; staleUntil: number };
    const now = Date.now();
    if (now >= entry.staleUntil) return undefined;
    return { value: entry.value, storedAt: entry.storedAt, fresh: now < entry.freshUntil };
  }

  async set(key: string, value: T, storedAt: number, notAfter?: number) {
    const { freshUntil, staleUntil } = lifetime(this.#policy, storedAt, notAfter);
    const ttl = Math.ceil(staleUntil - Date.now());
    if (ttl <= 0) return;
    const entry = JSON.stringify({ value, storedAt, freshUntil, staleUntil });
    const expiration = Number.isFinite(ttl) ? { expiration: { type: 'PX' as const, value: ttl } } : {};
    await this.#client.set(this.#prefix + key, entry, expiration);
  }
}

class RedisSlotClock implements SlotClock {
  readonly #client: Client;
  readonly #key: string;

  constructor(client: Client, key: string) {
    this.#client = client;
    this.#key = key;
  }

  async reserve(intervalMs: number, maxWaitMs: number): Promise<number | null> {
    const wait = Number(await this.#client.eval(RESERVE, {
      keys: [this.#key],
      arguments: [String(intervalMs), ms(Math.min(maxWaitMs, 3_600_000))],
    }));
    return wait < 0 ? null : wait;
  }

  async pause(pauseMs: number): Promise<void> {
    await this.#client.eval(PAUSE, { keys: [this.#key], arguments: [ms(pauseMs)] });
  }
}

class RedisBreakerStore implements BreakerStore {
  readonly #client: Client;
  readonly #keys: string[];
  readonly #options: BreakerOptions;

  constructor(client: Client, key: string, options: BreakerOptions) {
    this.#client = client;
    this.#keys = [key, `${key}:trial`];
    this.#options = options;
  }

  async admit(): Promise<Admission> {
    const [allowed, detail] = (await this.#client.eval(ADMIT, { keys: this.#keys, arguments: [ms(this.#options.openMs)] })) as number[];
    return allowed === 1 ? { allow: true, trial: detail === 1 } : { allow: false, retryAfterMs: detail };
  }

  async succeeded(trial: boolean): Promise<void> {
    await this.#client.del(trial ? this.#keys : this.#keys[0]);
  }

  async failed(trial: boolean): Promise<void> {
    await this.#client.eval(FAILED, { keys: this.#keys, arguments: [trial ? '1' : '0', String(this.#options.failureThreshold)] });
  }

  async state(): Promise<BreakerState> {
    return (await this.#client.eval(STATE, { keys: this.#keys, arguments: [ms(this.#options.openMs)] })) as BreakerState;
  }
}

class RedisKeyValue implements KeyValueStore {
  readonly #client: Client;
  readonly #prefix: string;

  constructor(client: Client, prefix: string) {
    this.#client = client;
    this.#prefix = prefix;
  }

  async get(key: string) {
    return (await this.#client.get(this.#prefix + key)) ?? undefined;
  }

  async set(key: string, value: string, ttlMs: number) {
    await this.#client.set(this.#prefix + key, value, { expiration: { type: 'PX', value: Math.ceil(ttlMs) } });
  }

  async setIfAbsent(key: string, value: string, ttlMs: number) {
    const reply = await this.#client.set(this.#prefix + key, value, { expiration: { type: 'PX', value: Math.ceil(ttlMs) }, condition: 'NX' });
    return reply === 'OK';
  }

  async take(key: string) {
    return (await this.#client.getDel(this.#prefix + key)) ?? undefined;
  }

  async delete(key: string) {
    await this.#client.del(this.#prefix + key);
  }
}

// Each project is one JSON value, changed with compare-and-set: read it, apply
// the change, write it back only if nobody wrote in between, else read again.
class RedisProjectStore implements ProjectStore {
  readonly #client: Client;
  readonly #prefix: string;

  constructor(client: Client, prefix: string) {
    this.#client = client;
    this.#prefix = prefix;
  }

  async seed(projects: Project[]): Promise<void> {
    for (const project of projects) {
      await this.#client.set(this.#prefix + project.id, JSON.stringify(project), { condition: 'NX' });
    }
  }

  async get(id: string): Promise<Project | undefined> {
    const raw = await this.#client.get(this.#prefix + id);
    return raw ? (JSON.parse(raw) as Project) : undefined;
  }

  async updateItem(projectId: string, itemId: string, expectedRev: number, changes: ItemChanges): Promise<UpdateResult> {
    const key = this.#prefix + projectId;
    for (let attempt = 0; attempt < 10; attempt++) {
      const raw = await this.#client.get(key);
      if (!raw) return 'not_found';
      const result = applyChange(JSON.parse(raw) as Project, itemId, expectedRev, changes);
      if (typeof result === 'string') return result;
      const written = await this.#client.eval(COMPARE_AND_SET, { keys: [key], arguments: [raw, JSON.stringify(result.project)] });
      if (written === 1) return result;
    }
    throw new Error(`project ${projectId} kept changing while it was being written`);
  }
}

class RedisEventBus implements EventBus {
  readonly #client: Client;
  readonly #channel: string;
  readonly #listeners = new Set<(event: ProjectEvent) => void>();
  readonly #onError: (message: string, err: unknown) => void;

  constructor(client: Client, channel: string, onError: (message: string, err: unknown) => void) {
    this.#client = client;
    this.#channel = channel;
    this.#onError = onError;
  }

  async listen(subscriber: Client): Promise<void> {
    await subscriber.subscribe(this.#channel, (message) => {
      let event: ProjectEvent;
      try {
        event = JSON.parse(message) as ProjectEvent;
      } catch (err) {
        this.#onError('a project event that is not JSON', err);
        return;
      }
      for (const listener of this.#listeners) listener(event);
    });
  }

  async publish(event: ProjectEvent): Promise<void> {
    await this.#client.publish(this.#channel, JSON.stringify(event));
  }

  subscribe(listener: (event: ProjectEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

// The URL without its password, for messages.
function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return 'REDIS_URL';
  }
}

// Starts connecting, and waits for it until `timeoutMs` or the first error,
// whichever comes first. A Redis that isn't there doesn't stop the service:
// the client goes on trying in the background, and the memory backup serves
// meanwhile.
async function connect(client: Client, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let onError: (() => void) | undefined;
  const connecting = client.connect().then(
    () => true,
    () => false, // destroyed before it ever connected
  );
  const gaveUp = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
    onError = () => resolve(false);
    client.once('error', onError);
  });
  try {
    return await Promise.race([connecting, gaveUp]);
  } finally {
    clearTimeout(timer);
    client.off('error', onError!);
  }
}

export async function createRedisState(options: RedisStateOptions): Promise<RedisState> {
  const prefix = options.prefix ?? 'integration:';
  const onError = options.onError ?? (() => {});
  const where = safeUrl(options.url);
  const client: Client = createClient({
    url: options.url,
    disableOfflineQueue: true, // fail at once while disconnected, rather than queue
    commandOptions: { timeout: options.commandTimeoutMs ?? 500, rejectInFlight: true },
    socket: { connectTimeout: 2000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 2000) },
  });
  let lastError = '';
  const report = (which: string) => (err: Error) => {
    if (err.message === lastError) return; // reconnect attempts repeat the same error
    lastError = err.message;
    onError(`Redis at ${where} (${which}): ${err.message}; using the memory backup until it's back`, err);
  };
  client.on('error', report('commands'));
  let readySince = 0;
  client.on('ready', () => {
    readySince = Date.now();
    if (lastError) onError(`Redis at ${where} is back`, undefined);
    lastError = '';
  });

  // Subscribing takes a connection of its own. It subscribes once connected,
  // and the client renews the subscription after every reconnect.
  const subscriber = client.duplicate();
  subscriber.on('error', report('events'));
  const events = new RedisEventBus(client, `${prefix}project-events`, onError);
  let subscribed = false;
  subscriber.on('ready', () => {
    if (subscribed) return;
    subscribed = true;
    events.listen(subscriber).catch((err: unknown) => {
      subscribed = false; // tried again at the next reconnect
      onError('Redis: could not subscribe to project events', err);
    });
  });
  subscriber.connect().catch(() => {}); // only fails if closed before it ever connected

  const connectTimeoutMs = options.connectTimeoutMs ?? 3000;
  if (!(await connect(client, connectTimeoutMs))) {
    onError(`Redis at ${where} isn't reachable yet; starting on the memory backup, and connecting in the background`, undefined);
  }

  let projects: Promise<RedisProjectStore> | undefined;
  const close = async (c: Client) => (c.isReady ? c.close() : c.destroy());
  return {
    kind: 'redis',
    connected: () => client.isReady,
    readySince: () => readySince,
    cache: <T>(name: string, policy: CachePolicy) => new RedisCacheStore<T>(client, `${prefix}cache:${name}:`, policy),
    slotClock: (name) => new RedisSlotClock(client, `${prefix}rate:${name}`),
    breakerStore: (name, breakerOptions) => new RedisBreakerStore(client, `${prefix}breaker:${name}`, breakerOptions),
    keyValue: (namespace) => new RedisKeyValue(client, `${prefix}${namespace}:`),
    // Seeded on first use, so a Redis that comes up late still gets the projects.
    projects: (seed) => {
      projects ??= (async () => {
        const store = new RedisProjectStore(client, `${prefix}project:`);
        await store.seed(seed);
        return store;
      })();
      projects.catch(() => (projects = undefined));
      return projects;
    },
    events,
    close: async () => {
      await Promise.allSettled([close(subscriber), close(client)]);
    },
  };
}
