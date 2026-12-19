// The memory backup behind Redis. When Redis can't be reached, or stops
// answering, each replica carries on with state of its own, and goes back to
// Redis by itself once it's there again:
//
// - cache: every answer is also kept in memory, so a replica still has what it
//   fetched itself. Other replicas' answers are fetched again.
// - rate limits: each replica keeps to its share of each system's limit
//   (1 / REPLICAS), so together they still stay under it.
// - circuit breakers: each replica counts the failures it sees itself.
// - proposals and webhook ids: kept in memory. A proposal made meanwhile can
//   only be confirmed on the replica that made it.
// - project changes: delivered to the workspaces on the same replica.
// - projects: read from the last copy this replica saw. Writes are refused
//   (503, "try again") rather than made in one replica's memory, where they
//   would be lost or clash when Redis comes back.
//
// After a failed call, Redis isn't tried again for `retryMs` (or until it
// reconnects), so a Redis that hangs costs one request one timeout, not every
// call.
import type { CachePolicy, CacheStore } from '../lib/cache.ts';
import type { Admission, BreakerOptions, BreakerState, BreakerStore } from '../lib/circuit-breaker.ts';
import type { SlotClock } from '../lib/rate-limiter.ts';
import type { ItemChanges, Project, ProjectStore, UpdateResult } from '../projects.ts';
import { createMemoryState } from './memory.ts';
import type { EventBus, KeyValueStore, ProjectEvent, SharedState } from './types.ts';

export interface FallbackOptions {
  replicas: number; // how many replicas share each system's limit while Redis is down
  retryMs?: number; // after a failed call, how long to use memory before trying Redis again
  onError?: (message: string, err: unknown) => void;
}

type Primary = SharedState & { readySince?(): number };

// Whether to try Redis now.
class Gate {
  readonly #primary: Primary;
  readonly #retryMs: number;
  readonly #onError: (message: string, err: unknown) => void;
  #trippedAt = 0;
  #until = 0;

  constructor(primary: Primary, retryMs: number, onError: (message: string, err: unknown) => void) {
    this.#primary = primary;
    this.#retryMs = retryMs;
    this.#onError = onError;
  }

  open(): boolean {
    if (!this.#primary.connected()) return false;
    const reconnected = (this.#primary.readySince?.() ?? 0) > this.#trippedAt;
    return reconnected || Date.now() >= this.#until;
  }

  trip(err: unknown): void {
    if (this.open()) {
      const message = err instanceof Error ? err.message : String(err);
      this.#onError(`Redis call failed (${message}); using the memory backup for up to ${this.#retryMs} ms`, err);
    }
    this.#trippedAt = Date.now();
    this.#until = this.#trippedAt + this.#retryMs;
  }

  // Redis if it's usable, else (or if it fails) the backup.
  async run<T>(primary: () => Promise<T>, backup: () => Promise<T>): Promise<T> {
    if (this.open()) {
      try {
        return await primary();
      } catch (err) {
        this.trip(err);
      }
    }
    return backup();
  }

  // Redis too, if it's usable; its failure is noted, not thrown.
  async also(primary: () => Promise<unknown>): Promise<void> {
    if (!this.open()) return;
    try {
      await primary();
    } catch (err) {
      this.trip(err);
    }
  }
}

class FallbackCache<T> implements CacheStore<T> {
  readonly #gate: Gate;
  readonly #primary: CacheStore<T>;
  readonly #backup: CacheStore<T>;

  constructor(gate: Gate, primary: CacheStore<T>, backup: CacheStore<T>) {
    this.#gate = gate;
    this.#primary = primary;
    this.#backup = backup;
  }

  async get(key: string) {
    return (await this.#gate.run(() => this.#primary.get(key), async () => undefined)) ?? this.#backup.get(key);
  }

  async set(key: string, value: T, storedAt: number, notAfter?: number) {
    await this.#backup.set(key, value, storedAt, notAfter);
    await this.#gate.also(() => this.#primary.set(key, value, storedAt, notAfter));
  }
}

class FallbackClock implements SlotClock {
  readonly #gate: Gate;
  readonly #primary: SlotClock;
  readonly #backup: SlotClock;
  readonly #share: number;

  constructor(gate: Gate, primary: SlotClock, backup: SlotClock, replicas: number) {
    this.#gate = gate;
    this.#primary = primary;
    this.#backup = backup;
    this.#share = Math.max(1, replicas);
  }

  reserve(intervalMs: number, maxWaitMs: number) {
    return this.#gate.run(
      () => this.#primary.reserve(intervalMs, maxWaitMs),
      () => this.#backup.reserve(intervalMs * this.#share, maxWaitMs),
    );
  }

  async pause(ms: number) {
    await this.#backup.pause(ms);
    await this.#gate.also(() => this.#primary.pause(ms));
  }
}

// The backup hears every outcome too, so it knows this replica's recent
// failures when it takes over.
class FallbackBreaker implements BreakerStore {
  readonly #gate: Gate;
  readonly #primary: BreakerStore;
  readonly #backup: BreakerStore;

  constructor(gate: Gate, primary: BreakerStore, backup: BreakerStore) {
    this.#gate = gate;
    this.#primary = primary;
    this.#backup = backup;
  }

  admit(): Promise<Admission> {
    return this.#gate.run(() => this.#primary.admit(), () => this.#backup.admit());
  }

  async succeeded(trial: boolean) {
    await this.#backup.succeeded(trial);
    await this.#gate.also(() => this.#primary.succeeded(trial));
  }

  async failed(trial: boolean) {
    await this.#backup.failed(trial);
    await this.#gate.also(() => this.#primary.failed(trial));
  }

  state(): Promise<BreakerState> {
    return this.#gate.run(() => this.#primary.state(), () => this.#backup.state());
  }
}

// A value written while Redis was down lives in the backup; reads look there
// when Redis has nothing.
class FallbackKeyValue implements KeyValueStore {
  readonly #gate: Gate;
  readonly #primary: KeyValueStore;
  readonly #backup: KeyValueStore;

  constructor(gate: Gate, primary: KeyValueStore, backup: KeyValueStore) {
    this.#gate = gate;
    this.#primary = primary;
    this.#backup = backup;
  }

  async get(key: string) {
    return (await this.#gate.run(() => this.#primary.get(key), async () => undefined)) ?? this.#backup.get(key);
  }

  set(key: string, value: string, ttlMs: number) {
    return this.#gate.run(
      () => this.#primary.set(key, value, ttlMs),
      () => this.#backup.set(key, value, ttlMs),
    );
  }

  setIfAbsent(key: string, value: string, ttlMs: number) {
    return this.#gate.run(
      async () => (await this.#backup.get(key)) === undefined && this.#primary.setIfAbsent(key, value, ttlMs),
      () => this.#backup.setIfAbsent(key, value, ttlMs),
    );
  }

  async take(key: string) {
    const local = await this.#backup.take(key);
    return (await this.#gate.run(() => this.#primary.take(key), async () => undefined)) ?? local;
  }

  async delete(key: string) {
    await this.#backup.delete(key);
    await this.#gate.also(() => this.#primary.delete(key));
  }
}

class FallbackProjects implements ProjectStore {
  readonly #gate: Gate;
  readonly #primary: () => Promise<ProjectStore>;
  readonly #lastSeen = new Map<string, Project>();

  constructor(gate: Gate, primary: () => Promise<ProjectStore>, seed: Project[]) {
    this.#gate = gate;
    this.#primary = primary;
    for (const project of seed) this.#lastSeen.set(project.id, structuredClone(project));
  }

  async get(id: string): Promise<Project | undefined> {
    if (this.#gate.open()) {
      try {
        const project = await (await this.#primary()).get(id);
        if (project) this.#lastSeen.set(id, structuredClone(project));
        return project;
      } catch (err) {
        this.#gate.trip(err);
      }
    }
    const copy = this.#lastSeen.get(id);
    return copy && structuredClone(copy);
  }

  async updateItem(projectId: string, itemId: string, expectedRev: number, changes: ItemChanges): Promise<UpdateResult> {
    if (!this.#gate.open()) return 'unavailable';
    try {
      const result = await (await this.#primary()).updateItem(projectId, itemId, expectedRev, changes);
      if (typeof result !== 'string') this.#lastSeen.set(projectId, structuredClone(result.project));
      return result;
    } catch (err) {
      // A write whose answer was lost may still have happened: the client reloads and sees.
      this.#gate.trip(err);
      return 'unavailable';
    }
  }
}

// An event goes through Redis to every replica; if that fails, at least to
// the workspaces on this one. Listeners hear both, and an event only ever
// takes one of the two ways.
class FallbackEvents implements EventBus {
  readonly #gate: Gate;
  readonly #primary: EventBus;
  readonly #backup: EventBus;

  constructor(gate: Gate, primary: EventBus, backup: EventBus) {
    this.#gate = gate;
    this.#primary = primary;
    this.#backup = backup;
  }

  publish(event: ProjectEvent) {
    return this.#gate.run(() => this.#primary.publish(event), () => this.#backup.publish(event));
  }

  subscribe(listener: (event: ProjectEvent) => void) {
    const offPrimary = this.#primary.subscribe(listener);
    const offBackup = this.#backup.subscribe(listener);
    return () => {
      offPrimary();
      offBackup();
    };
  }
}

export function withMemoryBackup(primary: Primary, options: FallbackOptions): SharedState {
  const backup = createMemoryState();
  const gate = new Gate(primary, options.retryMs ?? 2000, options.onError ?? (() => {}));
  let projects: FallbackProjects | undefined;
  return {
    kind: primary.kind,
    connected: () => gate.open(), // false while the backup is in use
    cache: <T>(name: string, policy: CachePolicy) => new FallbackCache<T>(gate, primary.cache<T>(name, policy), backup.cache<T>(name, policy)),
    slotClock: (name) => new FallbackClock(gate, primary.slotClock(name), backup.slotClock(name), options.replicas),
    breakerStore: (name: string, breakerOptions: BreakerOptions) =>
      new FallbackBreaker(gate, primary.breakerStore(name, breakerOptions), backup.breakerStore(name, breakerOptions)),
    keyValue: (namespace) => new FallbackKeyValue(gate, primary.keyValue(namespace), backup.keyValue(namespace)),
    projects: async (seed) => (projects ??= new FallbackProjects(gate, () => primary.projects(seed), seed)),
    events: new FallbackEvents(gate, primary.events, backup.events),
    close: () => primary.close(),
  };
}
