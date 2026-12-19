// The adapter registry. Each file in src/adapters/ is one enterprise system:
// its settings (where it is, timeouts, retries, cache TTLs, limits), its adapter
// (the only code that knows the vendor's API) and the sidebar section it feeds.
// The service loads every file in that folder at start-up, so adding a system
// means adding a file there. No other adapter, route or core file changes.
import { readdirSync } from 'node:fs';
import { CachedSource, type CachePolicy } from './lib/cache.ts';
import { type BreakerOptions, CircuitBreaker } from './lib/circuit-breaker.ts';
import type { Env } from './lib/env.ts';
import { RateLimiter } from './lib/rate-limiter.ts';
import type { RetryPolicy } from './lib/retry.ts';
import type { Item } from './projects.ts';
import type { LoadedSection, SectionContext, SectionDefinition } from './sidebar.ts';
import { createMemoryState, type SharedState } from './state/index.ts';

export interface AdapterModule<A = unknown, S = unknown> {
  id: string; // names the system; its sidebar section has the same key
  settings(env: Env): S;
  create(settings: S, shared: AdapterState): A; // one adapter per process, shared by every request
  section?: SectionDefinition<A>;
  health?(adapter: A): Record<string, unknown> | Promise<Record<string, unknown>>; // shown on GET /health
}

// The guards an adapter puts in front of its system. They keep their state in
// the service's shared state (memory, or Redis when there are several replicas)
// under the adapter's id, so every replica shares one cache, one rate limit and
// one circuit breaker per system. An adapter needs no other knowledge of Redis.
export interface AdapterState {
  cache<T>(name: string, policy: CachePolicy, notAfter?: (value: T) => number): CachedSource<T>;
  rateLimiter(perSecond: number): RateLimiter;
  breaker(options: BreakerOptions): CircuitBreaker;
}

function adapterState(id: string, state: SharedState): AdapterState {
  return {
    cache: <T>(name: string, policy: CachePolicy, notAfter?: (value: T) => number) =>
      new CachedSource<T>(state.cache<T>(`${id}:${name}`, policy), notAfter),
    rateLimiter: (perSecond) => new RateLimiter(perSecond, state.slotClock(id)),
    breaker: (options) => new CircuitBreaker(options, state.breakerStore(id, options)),
  };
}

// What most HTTP systems need. An adapter's settings usually extend it.
export interface SystemSettings {
  url: string;
  timeoutMs: number; // one HTTP attempt
  retry: RetryPolicy;
  cache: CachePolicy;
}

export function defineAdapter<A, S>(module: AdapterModule<A, S>): AdapterModule<A, S> {
  return module;
}

export const ADAPTERS_DIR = new URL('./adapters/', import.meta.url);

// Every adapter file in the given folders, in name order.
export async function loadAdapters(dirs: URL[] = [ADAPTERS_DIR]): Promise<AdapterModule[]> {
  const modules: AdapterModule[] = [];
  for (const dir of dirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts')).sort()) {
      const url = new URL(file, dir);
      const { default: module } = (await import(url.href)) as { default?: unknown };
      if (!isAdapterModule(module)) {
        throw new Error(`${url.pathname} doesn't export an adapter: end it with "export default defineAdapter({ ... })"`);
      }
      if (modules.some((m) => m.id === module.id)) throw new Error(`Two adapters are called "${module.id}"`);
      modules.push(module);
    }
  }
  return modules;
}

function isAdapterModule(value: unknown): value is AdapterModule {
  const m = value as Partial<AdapterModule> | undefined;
  return typeof m?.id === 'string' && typeof m.settings === 'function' && typeof m.create === 'function';
}

export interface BoundSection {
  id: string;
  appliesTo(item: Item): boolean;
  load(ctx: SectionContext): Promise<LoadedSection>;
}

// The running adapters, one per system.
export class Systems {
  readonly #adapters = new Map<string, unknown>();
  readonly #modules: AdapterModule[];
  readonly sections: BoundSection[];

  constructor(modules: AdapterModule[], settings: Readonly<Record<string, unknown>>, state: SharedState = createMemoryState()) {
    this.#modules = modules;
    for (const module of modules) this.#adapters.set(module.id, module.create(settings[module.id], adapterState(module.id, state)));
    this.sections = modules.flatMap((module): BoundSection[] => {
      const section = module.section;
      if (!section) return [];
      const adapter = this.#adapters.get(module.id);
      return [{ id: module.id, appliesTo: (item) => section.appliesTo(item), load: (ctx) => section.load(adapter, ctx) }];
    });
  }

  // The adapter of a system that core code depends on: systems.get(catalogueSystem).
  get<A>(module: AdapterModule<A>): A {
    if (!this.#adapters.has(module.id)) throw new Error(`The ${module.id} adapter isn't loaded`);
    return this.#adapters.get(module.id) as A;
  }

  async health(): Promise<Record<string, Record<string, unknown>>> {
    const health: Record<string, Record<string, unknown>> = {};
    for (const module of this.#modules) {
      if (module.health) health[module.id] = await module.health(this.#adapters.get(module.id));
    }
    return health;
  }
}
