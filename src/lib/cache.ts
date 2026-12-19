import { asSystemError, type FailureReason, SystemError } from './errors.ts';

export interface CachePolicy {
  freshMs: number;    // served as is, without asking the system
  maxStaleMs: number; // after that, kept only as a fallback for when the system fails
}

export interface CacheHit<T> {
  value: T;
  storedAt: number;
  fresh: boolean;
}

// Where cached answers live: in process memory (one replica), or in Redis
// (shared by every replica, see src/state/redis.ts). A store that can't be
// reached behaves as a miss; it never fails a request.
export interface CacheStore<T> {
  get(key: string): Promise<CacheHit<T> | undefined>;
  // `storedAt` is when the value came from the system. `notAfter` cuts both
  // periods short, for data that carries its own expiry (a price quote is only
  // valid for 24 hours).
  set(key: string, value: T, storedAt: number, notAfter?: number): Promise<void>;
}

interface Entry<T> {
  value: T;
  storedAt: number;
  freshUntil: number;
  staleUntil: number;
}

// When an entry stored now stops being fresh, and stops being kept at all.
export function lifetime(policy: CachePolicy, now: number, notAfter = Infinity) {
  const staleUntil = Math.min(now + policy.maxStaleMs, notAfter);
  return { freshUntil: Math.min(now + policy.freshMs, staleUntil), staleUntil };
}

// A map with a fresh period and a stale period per entry, and a size cap
// (oldest entry out first).
export class TtlCache<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #policy: CachePolicy;
  readonly #maxEntries: number;

  constructor(policy: CachePolicy, maxEntries = 10_000) {
    this.#policy = policy;
    this.#maxEntries = maxEntries;
  }

  get(key: string, now = Date.now()): CacheHit<T> | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (now >= entry.staleUntil) {
      this.#entries.delete(key);
      return undefined;
    }
    return { value: entry.value, storedAt: entry.storedAt, fresh: now < entry.freshUntil };
  }

  set(key: string, value: T, notAfter = Infinity, now = Date.now()): void {
    const { freshUntil, staleUntil } = lifetime(this.#policy, now, notAfter);
    if (staleUntil <= now) return;
    this.#entries.delete(key);
    this.#entries.set(key, { value, storedAt: now, freshUntil, staleUntil });
    if (this.#entries.size > this.#maxEntries) {
      this.#entries.delete(this.#entries.keys().next().value!);
    }
  }
}

export class MemoryCacheStore<T> implements CacheStore<T> {
  readonly #cache: TtlCache<T>;

  constructor(policy: CachePolicy) {
    this.#cache = new TtlCache(policy);
  }

  async get(key: string): Promise<CacheHit<T> | undefined> {
    return this.#cache.get(key);
  }

  async set(key: string, value: T, storedAt: number, notAfter?: number): Promise<void> {
    this.#cache.set(key, value, notAfter, storedAt);
  }
}

export type Outcome<T> = { status: 'ok'; value: T; asOf: number } | Fallback<T>;

// What a caller gets when the system failed or was too slow. If it was only
// too slow, the call is still running, and `later` is what it will bring.
export type Fallback<T> = (
  | { status: 'stale'; value: T; asOf: number; reason: FailureReason; message: string }
  | { status: 'unavailable'; reason: FailureReason; message: string; retryAfterMs?: number; detail?: unknown }
) & { later?: Promise<Outcome<T>> };

// A cache in front of one kind of call to a system:
// - a fresh entry is served without a call;
// - otherwise the call is made, and the caller waits for it until its deadline;
// - if the call fails or the deadline passes, a stale entry is served if there
//   is one, marked as stale, else the reason it's unavailable;
// - a call that outlives the caller's deadline still finishes and fills the
//   cache for the next request, and the caller gets a promise of its result
//   (`later`), so the answer can be pushed to a screen that's still open;
// - callers asking for the same key at the same time share one call (within
//   one replica; across replicas the shared cache does most of that work).
export class CachedSource<T> {
  readonly #store: CacheStore<T>;
  readonly #inflight = new Map<string, Promise<{ value: T; at: number }>>();
  readonly #notAfter: (value: T) => number;

  constructor(store: CacheStore<T>, notAfter: (value: T) => number = () => Infinity) {
    this.#store = store;
    this.#notAfter = notAfter;
  }

  async get(key: string, load: () => Promise<T>, deadline: number): Promise<Outcome<T>> {
    const hit = await this.#store.get(key);
    if (hit?.fresh) return { status: 'ok', value: hit.value, asOf: hit.storedAt };
    const call = this.#load(key, load);
    try {
      const { value, at } = await beforeDeadline(call, deadline);
      return { status: 'ok', value, asOf: at };
    } catch (err) {
      const outcome = fallback(err, hit);
      if (err instanceof DeadlinePassed) {
        outcome.later = call.then(
          ({ value, at }): Outcome<T> => ({ status: 'ok', value, asOf: at }),
          (lateErr: unknown) => fallback(lateErr, hit),
        );
      }
      return outcome;
    }
  }

  #load(key: string, load: () => Promise<T>): Promise<{ value: T; at: number }> {
    const running = this.#inflight.get(key);
    if (running) return running;
    const call = load().then(async (value) => {
      const at = Date.now();
      await this.#store.set(key, value, at, this.#notAfter(value));
      return { value, at };
    });
    this.#inflight.set(key, call);
    const forget = () => this.#inflight.delete(key);
    call.then(forget, forget);
    return call;
  }
}

function fallback<T>(err: unknown, hit: { value: T; storedAt: number } | undefined): Fallback<T> {
  const e = asSystemError(err);
  if (hit && e.reason !== 'not_found' && e.reason !== 'rejected' && e.reason !== 'unauthorized') {
    return { status: 'stale', value: hit.value, asOf: hit.storedAt, reason: e.reason, message: e.message };
  }
  return { status: 'unavailable', reason: e.reason, message: e.message, retryAfterMs: e.retryAfterMs, detail: e.detail };
}

// The caller stopped waiting; the call itself may still be running.
export class DeadlinePassed extends SystemError {
  constructor(message: string) {
    super('timeout', message);
    this.name = 'DeadlinePassed';
  }
}

// Wait for `promise` until `deadline` (a Date.now() time). The work itself goes on.
export function beforeDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
  const ms = deadline - Date.now();
  if (ms <= 0) return Promise.reject(new DeadlinePassed('no time left in the budget'));
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlinePassed(`no answer within the ${ms} ms budget`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
