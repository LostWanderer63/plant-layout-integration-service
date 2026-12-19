// State that has to be the same on every replica of the service: cached
// answers, each system's rate-limit clock and circuit breaker, the assistant's
// proposals, the projects (standing in for the host), and the project events
// that open workspaces listen to.
//
// Two backends: memory (one process; the default, nothing to install) and
// Redis (REDIS_URL set; any number of replicas), always with a memory backup
// behind it for when Redis can't be reached (see fallback.ts). Tokens are never
// put here: exchanged tokens stay in the memory of the replica that got them.
import type { CacheStore, CachePolicy } from '../lib/cache.ts';
import type { BreakerOptions, BreakerStore } from '../lib/circuit-breaker.ts';
import type { SlotClock } from '../lib/rate-limiter.ts';
import type { Project, ProjectStore } from '../projects.ts';

export interface KeyValueStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  take(key: string): Promise<string | undefined>; // read and delete in one step: for single-use values
  delete(key: string): Promise<void>;
}

// Something changed in a project: a re-size here, or a change in the host.
// It says what changed, never the data itself, so it carries no prices: each
// workspace reloads what it shows, with its own user's entitlements.
export interface ProjectEvent {
  type: 'project_changed';
  projectId: string;
  version?: number;
  itemIds: string[];
  source: 'workspace' | 'host';
  by?: { id: string; name: string };
  at: string;
}

export interface EventBus {
  publish(event: ProjectEvent): Promise<void>; // never throws: a lost notice mustn't undo a change
  subscribe(listener: (event: ProjectEvent) => void): () => void;
}

export interface SharedState {
  readonly kind: 'memory' | 'redis';
  connected(): boolean; // false while Redis can't be reached (memory: always true)
  cache<T>(name: string, policy: CachePolicy): CacheStore<T>;
  slotClock(name: string): SlotClock;
  breakerStore(name: string, options: BreakerOptions): BreakerStore;
  keyValue(namespace: string): KeyValueStore;
  projects(seed: Project[]): Promise<ProjectStore>; // seeded once; later replicas find the projects there
  readonly events: EventBus;
  close(): Promise<void>;
}
