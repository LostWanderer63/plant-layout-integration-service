import { setTimeout as sleep } from 'node:timers/promises';
import { SystemError } from './errors.ts';

export type Priority = 'interactive' | 'background';

// The next free slot under one system's limit. The memory clock serves one
// replica; the Redis clock (src/state/redis.ts) is shared by all of them, so
// together they stay under the system's limit for the whole service.
export interface SlotClock {
  // Take the next free slot if it starts within `maxWaitMs`: the wait in ms, or null.
  reserve(intervalMs: number, maxWaitMs: number): Promise<number | null>;
  // Nothing more for `ms` (the system said 429).
  pause(ms: number): Promise<void>;
}

export class MemorySlotClock implements SlotClock {
  #next = 0;

  async reserve(intervalMs: number, maxWaitMs: number): Promise<number | null> {
    const now = Date.now();
    const start = Math.max(now, this.#next);
    if (start - now > maxWaitMs) return null;
    this.#next = start + intervalMs;
    return start - now;
  }

  async pause(ms: number): Promise<void> {
    this.#next = Math.max(this.#next, Date.now() + ms);
  }
}

interface Waiter {
  rank: number; // 0 interactive, 1 background
  seq: number;
  until: number;
  resolve: () => void;
  reject: (err: Error) => void;
}

// Keeps calls to one system under `perSecond`, by spacing them evenly: never
// more than `perSecond` in any one-second window, unlike a bucket that allows
// bursts. Calls waiting in this replica are served interactive first, then in
// arrival order; each one takes the next slot on the clock. A call that can't
// get a slot before its own `until` is refused at once, so the caller can fall
// back to cached data instead of waiting.
export class RateLimiter {
  readonly #intervalMs: number;
  readonly #clock: SlotClock;
  #queue: Waiter[] = [];
  #seq = 0;
  #pumping = false;
  #nextSlot = 0; // this replica's view of when the next slot starts, for refusing early

  constructor(perSecond: number, clock: SlotClock = new MemorySlotClock()) {
    this.#intervalMs = 1000 / perSecond;
    this.#clock = clock;
  }

  get queued(): number {
    return this.#queue.length;
  }

  acquire(priority: Priority, until: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = { rank: priority === 'interactive' ? 0 : 1, seq: this.#seq++, until, resolve, reject };
      this.#queue.push(waiter);
      this.#queue.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
      const ahead = this.#queue.indexOf(waiter);
      if (Math.max(Date.now(), this.#nextSlot) + ahead * this.#intervalMs > until) {
        this.#queue.splice(ahead, 1);
        reject(noSlot());
        return;
      }
      void this.#pump();
    });
  }

  // The system said 429: send nothing more for `ms`.
  pause(ms: number): void {
    this.#nextSlot = Math.max(this.#nextSlot, Date.now() + ms);
    this.#clock.pause(ms).catch(() => {});
  }

  // One slot at a time: take it from the clock, wait for it, then give it to
  // whoever is first in the queue by then.
  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#queue.length > 0) {
        const latest = Math.max(...this.#queue.map((w) => w.until));
        let wait: number | null;
        try {
          wait = await this.#clock.reserve(this.#intervalMs, latest - Date.now());
        } catch {
          wait = null; // a shared clock we can't reach: we can't prove we're under the limit
        }
        if (wait === null) {
          this.#refuse(() => true);
          continue;
        }
        const slot = Date.now() + wait;
        this.#nextSlot = slot;
        this.#refuse((w) => w.until < slot);
        if (wait > 0) await sleep(wait);
        this.#nextSlot = slot + this.#intervalMs;
        this.#queue.shift()?.resolve();
      }
    } finally {
      this.#pumping = false;
    }
  }

  #refuse(which: (waiter: Waiter) => boolean): void {
    this.#queue = this.#queue.filter((waiter) => {
      if (!which(waiter)) return true;
      waiter.reject(noSlot());
      return false;
    });
  }
}

function noSlot(): SystemError {
  return new SystemError('rate_limited', 'no free slot under the rate limit in time');
}
