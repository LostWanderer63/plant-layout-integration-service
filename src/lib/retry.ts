import { setTimeout as sleep } from 'node:timers/promises';
import { isRetryable, SystemError } from './errors.ts';

export interface RetryPolicy {
  attempts: number;    // tries in all, the first one included
  baseDelayMs: number; // the wait before try n is random in [0, base × 2^(n−2)] ("full jitter")
  maxDelayMs: number;  // cap on that range
}

// Run `attempt` until it succeeds, the error isn't worth retrying, the tries run
// out, or the next try couldn't start before `until`. A Retry-After from the
// system is a lower bound on the wait.
export async function retry<T>(
  attempt: () => Promise<T>,
  policy: RetryPolicy,
  until: number,
  random: () => number = Math.random,
): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      if (n >= policy.attempts || !isRetryable(err)) throw err;
      const range = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (n - 1));
      let delay = random() * range;
      if (err instanceof SystemError && err.retryAfterMs !== undefined) delay = Math.max(delay, err.retryAfterMs);
      if (Date.now() + delay >= until) throw err;
      await sleep(delay);
    }
  }
}
