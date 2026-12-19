import { isSystemFailure, SystemError } from './errors.ts';

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerOptions {
  failureThreshold: number; // failures in a row that open the circuit
  openMs: number;           // how long it stays open before one trial call
}

export type Admission = { allow: true; trial: boolean } | { allow: false; retryAfterMs: number };

// Where a breaker keeps its state: in process memory (one replica), or in Redis
// (src/state/redis.ts), so that when the sizing tool is down every replica
// stops calling it, not each one after its own five failures.
export interface BreakerStore {
  admit(): Promise<Admission>;
  succeeded(trial: boolean): Promise<void>;
  failed(trial: boolean): Promise<void>;
  state(): Promise<BreakerState>;
}

export class MemoryBreakerStore implements BreakerStore {
  #failures = 0;
  #open = false;
  #openedAt = 0;
  #trialRunning = false;
  readonly #options: BreakerOptions;
  readonly #now: () => number;

  constructor(options: BreakerOptions, now: () => number = Date.now) {
    this.#options = options;
    this.#now = now;
  }

  async state(): Promise<BreakerState> {
    if (!this.#open) return 'closed';
    return this.#now() - this.#openedAt >= this.#options.openMs ? 'half_open' : 'open';
  }

  async admit(): Promise<Admission> {
    const state = await this.state();
    if (state === 'closed') return { allow: true, trial: false };
    if (state === 'half_open' && !this.#trialRunning) {
      this.#trialRunning = true;
      return { allow: true, trial: true };
    }
    return { allow: false, retryAfterMs: Math.max(0, this.#openedAt + this.#options.openMs - this.#now()) };
  }

  async succeeded(trial: boolean): Promise<void> {
    this.#failures = 0;
    this.#open = false;
    if (trial) this.#trialRunning = false;
  }

  async failed(trial: boolean): Promise<void> {
    this.#failures++;
    if (trial || this.#failures >= this.#options.failureThreshold) {
      this.#open = true;
      this.#openedAt = this.#now();
    }
    if (trial) this.#trialRunning = false;
  }
}

// Closed: calls go through. After `failureThreshold` failures in a row it opens:
// calls fail at once, without waiting on a system that is down. After `openMs`
// it lets one trial call through (half open). Success closes it, failure opens
// it again. If its store can't be reached, calls go through: the rate limiter
// in front of it is the guard that fails closed.
export class CircuitBreaker {
  readonly #store: BreakerStore;

  constructor(options: BreakerOptions & { now?: () => number }, store?: BreakerStore) {
    this.#store = store ?? new MemoryBreakerStore(options, options.now);
  }

  state(): Promise<BreakerState> {
    return this.#store.state();
  }

  async run<T>(call: () => Promise<T>): Promise<T> {
    const admission = await this.#store.admit().catch((): Admission => ({ allow: true, trial: false }));
    if (!admission.allow) {
      throw new SystemError('circuit_open', 'the system is failing; calls are paused', { retryAfterMs: admission.retryAfterMs });
    }
    try {
      const value = await call();
      await this.#store.succeeded(admission.trial).catch(() => {});
      return value;
    } catch (err) {
      // An answer such as 404 or 422 means the system is up.
      const record = isSystemFailure(err) ? this.#store.failed(admission.trial) : this.#store.succeeded(admission.trial);
      await record.catch(() => {});
      throw err;
    }
  }
}
