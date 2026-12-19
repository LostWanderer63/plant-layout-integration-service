// Shared state in process memory: right for one replica. Two services given the
// same object (as the tests do) share it like two replicas sharing Redis.
import { type CachePolicy, type CacheStore, MemoryCacheStore } from '../lib/cache.ts';
import { type BreakerOptions, type BreakerStore, MemoryBreakerStore } from '../lib/circuit-breaker.ts';
import { MemorySlotClock, type SlotClock } from '../lib/rate-limiter.ts';
import { MemoryProjectStore, type Project, type ProjectStore } from '../projects.ts';
import type { EventBus, KeyValueStore, ProjectEvent, SharedState } from './types.ts';

class MemoryKeyValue implements KeyValueStore {
  readonly #entries = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | undefined> {
    const entry = this.#entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) this.#entries.delete(key);
    return this.#entries.get(key)?.value;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    const now = Date.now();
    for (const [k, e] of this.#entries) if (e.expiresAt <= now) this.#entries.delete(k);
    this.#entries.set(key, { value, expiresAt: now + ttlMs });
  }

  async setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    if ((await this.get(key)) !== undefined) return false;
    await this.set(key, value, ttlMs);
    return true;
  }

  async take(key: string): Promise<string | undefined> {
    const value = await this.get(key);
    this.#entries.delete(key);
    return value;
  }

  async delete(key: string): Promise<void> {
    this.#entries.delete(key);
  }
}

class MemoryEventBus implements EventBus {
  readonly #listeners = new Set<(event: ProjectEvent) => void>();

  async publish(event: ProjectEvent): Promise<void> {
    for (const listener of this.#listeners) queueMicrotask(() => listener(structuredClone(event)));
  }

  subscribe(listener: (event: ProjectEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
}

export function createMemoryState(): SharedState {
  const caches = new Map<string, CacheStore<unknown>>();
  const clocks = new Map<string, SlotClock>();
  const breakers = new Map<string, BreakerStore>();
  const stores = new Map<string, KeyValueStore>();
  let projects: ProjectStore | undefined;
  const once = <V>(map: Map<string, V>, name: string, make: () => V): V => {
    if (!map.has(name)) map.set(name, make());
    return map.get(name)!;
  };

  return {
    kind: 'memory',
    connected: () => true,
    cache: <T>(name: string, policy: CachePolicy) =>
      once(caches, name, () => new MemoryCacheStore<unknown>(policy)) as CacheStore<T>,
    slotClock: (name) => once(clocks, name, () => new MemorySlotClock()),
    breakerStore: (name: string, options: BreakerOptions) => once(breakers, name, () => new MemoryBreakerStore(options)),
    keyValue: (namespace) => once(stores, namespace, () => new MemoryKeyValue()),
    projects: async (seed: Project[]) => (projects ??= new MemoryProjectStore(seed)),
    events: new MemoryEventBus(),
    close: async () => {},
  };
}
