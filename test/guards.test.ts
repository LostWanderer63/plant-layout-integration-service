// Unit tests for the pieces that protect the service from slow, failing and
// rate-limited systems: cache, retries, circuit breaker and rate limiter.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { beforeDeadline, CachedSource, type CachePolicy, MemoryCacheStore, TtlCache } from '../src/lib/cache.ts';
import { CircuitBreaker } from '../src/lib/circuit-breaker.ts';
import { SystemError } from '../src/lib/errors.ts';
import { RateLimiter } from '../src/lib/rate-limiter.ts';
import { retry } from '../src/lib/retry.ts';
import { sleep } from './helpers.ts';

const memory = (policy: CachePolicy) => new MemoryCacheStore<number>(policy);
const upstream = () => new SystemError('upstream_error', 'server error (503)', { status: 503 });

describe('TtlCache', () => {
  it('serves an entry as fresh, then stale, then drops it', () => {
    const cache = new TtlCache<string>({ freshMs: 100, maxStaleMs: 1000 });
    cache.set('k', 'v', Infinity, 0);
    assert.deepEqual(cache.get('k', 50), { value: 'v', storedAt: 0, fresh: true });
    assert.deepEqual(cache.get('k', 500), { value: 'v', storedAt: 0, fresh: false });
    assert.equal(cache.get('k', 1000), undefined);
  });

  it('never keeps an entry past its own expiry (a quote past its validity)', () => {
    const cache = new TtlCache<string>({ freshMs: 100, maxStaleMs: 1000 });
    cache.set('quote', 'v', 60, 0);
    assert.equal(cache.get('quote', 59)?.fresh, true);
    assert.equal(cache.get('quote', 60), undefined);
  });

  it('drops the oldest entry past its size cap', () => {
    const cache = new TtlCache<number>({ freshMs: 1000, maxStaleMs: 1000 }, 2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    assert.equal(cache.get('a'), undefined);
    assert.equal(cache.get('c')?.value, 3);
  });
});

describe('CachedSource', () => {
  it('shares one call between callers asking for the same key at once', async () => {
    const source = new CachedSource<number>(memory({ freshMs: 1000, maxStaleMs: 1000 }));
    let calls = 0;
    const load = async () => {
      calls++;
      await sleep(20);
      return 42;
    };
    const results = await Promise.all([1, 2, 3].map(() => source.get('k', load, Date.now() + 500)));
    assert.equal(calls, 1);
    assert.deepEqual(results.map((r) => r.status), ['ok', 'ok', 'ok']);
  });

  it('answers "timeout" at the deadline, and the late answer still fills the cache', async () => {
    const source = new CachedSource<number>(memory({ freshMs: 1000, maxStaleMs: 1000 }));
    const first = await source.get('k', () => sleep(100).then(() => 7), Date.now() + 30);
    assert.equal(first.status, 'unavailable');
    assert.equal(first.status === 'unavailable' && first.reason, 'timeout');
    await sleep(120);
    const second = await source.get('k', () => Promise.reject(upstream()), Date.now() + 30);
    assert.equal(second.status, 'ok');
    assert.equal(second.status === 'ok' && second.value, 7);
  });

  it('a caller who stopped waiting gets a promise of the late answer', async () => {
    const source = new CachedSource<number>(memory({ freshMs: 1000, maxStaleMs: 1000 }));
    const first = await source.get('k', () => sleep(60).then(() => 7), Date.now() + 20);
    assert.equal(first.status, 'unavailable');
    assert.ok(first.later, 'the call is still running');
    const final = await first.later;
    assert.equal(final.status === 'ok' && final.value, 7);
  });

  it('no promise when the call itself failed: there is nothing more to wait for', async () => {
    const source = new CachedSource<number>(memory({ freshMs: 1000, maxStaleMs: 1000 }));
    const outcome = await source.get('k', () => Promise.reject(upstream()), Date.now() + 100);
    assert.equal(outcome.status, 'unavailable');
    assert.equal(outcome.later, undefined);
  });

  it('falls back to a stale value when the system fails', async () => {
    const source = new CachedSource<number>(memory({ freshMs: 10, maxStaleMs: 1000 }));
    await source.get('k', async () => 1, Date.now() + 100);
    await sleep(20);
    const outcome = await source.get('k', () => Promise.reject(upstream()), Date.now() + 100);
    assert.equal(outcome.status, 'stale');
    assert.equal(outcome.status === 'stale' && outcome.value, 1);
    assert.equal(outcome.status === 'stale' && outcome.reason, 'upstream_error');
  });

  it('beforeDeadline rejects at once when no time is left', async () => {
    await assert.rejects(beforeDeadline(sleep(10), Date.now() - 1), { reason: 'timeout' });
  });
});

describe('retry', () => {
  const policy = { attempts: 3, baseDelayMs: 5, maxDelayMs: 20 };

  it('retries a failing call and returns the first success', async () => {
    let tries = 0;
    const value = await retry(async () => {
      if (++tries < 3) throw upstream();
      return 'ok';
    }, policy, Date.now() + 1000);
    assert.equal(value, 'ok');
    assert.equal(tries, 3);
  });

  it('does not retry an error that retrying will not fix (a 4xx)', async () => {
    let tries = 0;
    await assert.rejects(
      retry(async () => {
        tries++;
        throw new SystemError('rejected', 'request refused (422)', { status: 422 });
      }, policy, Date.now() + 1000),
      { reason: 'rejected' },
    );
    assert.equal(tries, 1);
  });

  it('waits at least as long as Retry-After says', async () => {
    let tries = 0;
    const started = Date.now();
    await retry(async () => {
      if (++tries === 1) throw new SystemError('rate_limited', '429', { status: 429, retryAfterMs: 80 });
      return 'ok';
    }, policy, Date.now() + 1000);
    assert.ok(Date.now() - started >= 75, `waited ${Date.now() - started} ms`);
  });

  it('gives up instead of retrying past its time window', async () => {
    let tries = 0;
    await assert.rejects(
      retry(async () => {
        tries++;
        throw new SystemError('rate_limited', '429', { status: 429, retryAfterMs: 500 });
      }, policy, Date.now() + 100),
      { reason: 'rate_limited' },
    );
    assert.equal(tries, 1);
  });
});

describe('CircuitBreaker', () => {
  it('opens after repeated failures, refuses calls, then lets one trial through', async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 3, openMs: 1000, now: () => now });
    let calls = 0;
    const failing = async () => {
      calls++;
      throw upstream();
    };
    for (let i = 0; i < 3; i++) await assert.rejects(breaker.run(failing), { reason: 'upstream_error' });
    assert.equal(await breaker.state(), 'open');

    await assert.rejects(breaker.run(failing), { reason: 'circuit_open', retryAfterMs: 1000 });
    assert.equal(calls, 3, 'an open circuit does not call the system');

    now = 1000;
    assert.equal(await breaker.state(), 'half_open');
    await assert.rejects(breaker.run(failing), { reason: 'upstream_error' });
    assert.equal(await breaker.state(), 'open', 'a failed trial opens it again');

    now = 2000;
    assert.equal(await breaker.run(async () => 'ok'), 'ok');
    assert.equal(await breaker.state(), 'closed', 'a good trial closes it');
  });

  it("lets calls through when its shared store can't be reached", async () => {
    const down = () => Promise.reject(new Error('Redis is down'));
    const breaker = new CircuitBreaker(
      { failureThreshold: 1, openMs: 1000 },
      { admit: down, succeeded: down, failed: down, state: down },
    );
    assert.equal(await breaker.run(async () => 'ok'), 'ok');
    await assert.rejects(breaker.run(() => Promise.reject(upstream())), { reason: 'upstream_error' });
  });

  it('does not count answers such as 404 or 422 as failures', async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2, openMs: 1000 });
    for (let i = 0; i < 5; i++) {
      await assert.rejects(breaker.run(() => Promise.reject(new SystemError('not_found', '404'))));
    }
    assert.equal(await breaker.state(), 'closed');
  });
});

describe('RateLimiter', () => {
  it('spaces calls so no one-second window holds more than the limit', async () => {
    const limiter = new RateLimiter(20); // one every 50 ms
    const started = Date.now();
    const times: number[] = [];
    await Promise.all(
      Array.from({ length: 5 }, () => limiter.acquire('interactive', Date.now() + 2000).then(() => times.push(Date.now() - started))),
    );
    assert.ok(times[4]! >= 190, `5th call at ${times[4]} ms`);
  });

  it('serves interactive calls before background ones', async () => {
    const limiter = new RateLimiter(20);
    const order: string[] = [];
    const until = Date.now() + 2000;
    await limiter.acquire('background', until); // takes the free slot
    const waiting = [
      limiter.acquire('background', until).then(() => order.push('background')),
      limiter.acquire('interactive', until).then(() => order.push('interactive')),
    ];
    await Promise.all(waiting);
    assert.deepEqual(order, ['interactive', 'background']);
  });

  it('refuses at once a call that could not get a slot before its deadline', async () => {
    const limiter = new RateLimiter(2); // one every 500 ms
    await limiter.acquire('interactive', Date.now() + 1000);
    const started = Date.now();
    await assert.rejects(limiter.acquire('interactive', Date.now() + 100), { reason: 'rate_limited' });
    assert.ok(Date.now() - started < 50, 'it does not wait to find out');
  });

  it("refuses calls when its shared clock can't be reached: it can't prove the limit is kept", async () => {
    const down = () => Promise.reject(new Error('Redis is down'));
    const limiter = new RateLimiter(100, { reserve: down, pause: down });
    await assert.rejects(limiter.acquire('interactive', Date.now() + 1000), { reason: 'rate_limited' });
    limiter.pause(10); // and a 429 doesn't throw either
  });

  it('pauses after the system says 429', async () => {
    const limiter = new RateLimiter(100);
    limiter.pause(120);
    const started = Date.now();
    await limiter.acquire('interactive', Date.now() + 1000);
    assert.ok(Date.now() - started >= 110);
  });
});
