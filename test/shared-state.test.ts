// Several replicas of the service behave as one: they share cached answers,
// each system's rate limit and circuit breaker, the assistant's proposals and
// the projects. Runs on memory state by default, and on Redis with REDIS_URL
// set (each replica then has its own connections, as in production).
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { createClient } from '@redis/client';
import type { Client } from '@modelcontextprotocol/client';
import { sizingSystem } from '../src/adapters/sizing.ts';
import { settingsFor } from '../src/config.ts';
import { RateLimiter } from '../src/lib/rate-limiter.ts';
import { createSharedState, type SharedState } from '../src/state/index.ts';
import {
  callTool,
  eventually,
  LiveClient,
  mcpClient,
  PROJECT,
  REDIS_URL,
  sleep,
  type Stack,
  startProxy,
  startStack,
} from './helpers.ts';

const NO_REDIS = 'redis://user:secret@127.0.0.1:1'; // nothing listens there

describe('shared state across replicas', () => {
  let stack: Stack;
  let extra: { close(): unknown }[] = [];
  afterEach(async () => {
    for (const thing of extra) await thing.close();
    extra = [];
    await stack?.close();
    stack = undefined as unknown as Stack; // tests that need no stack don't close the last one again
  });

  it('a sizing result fetched by one replica is served by the other without calling the tool', async () => {
    stack = await startStack();
    const other = await stack.replica();
    assert.equal((await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales)).body.sections.sizing.status, 'ok');
    const second = await other.get(`${PROJECT}/items/DRV-04/sidebar`, stack.tokens.salesUS); // same motor data, another user
    assert.equal(second.body.sections.sizing.status, 'ok');
    assert.equal(stack.sizing.calls, 1);
  });

  it('when the sizing tool fails, the circuit opens for every replica', async () => {
    stack = await startStack({
      sizing: { down: true },
      config: (c) => {
        settingsFor(c, sizingSystem).breaker = { failureThreshold: 3, openMs: 60_000 };
      },
    });
    const other = await stack.replica();
    for (let i = 0; i < 5 && (await stack.deps.systems.get(sizingSystem).breaker.state()) !== 'open'; i++) {
      await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    }
    assert.equal((await other.get('/health')).body.systems.sizing.circuit, 'open');
    const calls = stack.sizing.calls;
    const elsewhere = await other.get(`${PROJECT}/items/DRV-01/sidebar`, stack.tokens.sales);
    assert.equal(elsewhere.body.sections.sizing.reason, 'circuit_open');
    assert.equal(stack.sizing.calls, calls, 'the other replica did not call the tool either');
  });

  it("two replicas together stay under a system's rate limit", async () => {
    stack = await startStack();
    const states: SharedState[] = [await stack.newState(), await stack.newState()];
    extra.push(...states);
    const limiters = states.map((state) => new RateLimiter(20, state.slotClock('limit-test'))); // one call every 50 ms in all
    const started = Date.now();
    const times: number[] = [];
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        limiters[i % 2]!.acquire('interactive', Date.now() + 3000).then(() => times.push(Date.now() - started)),
      ),
    );
    times.sort((a, b) => a - b);
    assert.ok(times[5]! >= 240, `the 6th slot came at ${times[5]} ms`);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    // Slots are 50 ms apart; timers under load can shift one by a few ms, but two
    // replicas never get the same slot.
    assert.ok(Math.min(...gaps) >= 20, `slots at ${times.join(', ')} ms`);
  });

  it('a proposal made on one replica is confirmed on the other, once, and watchers hear of it', async () => {
    stack = await startStack();
    const other = await stack.replica();
    const assistant: Client = await mcpClient(stack, stack.tokens.sales);
    extra.push(assistant);
    const live = await LiveClient.open(stack, stack.tokens.sales);
    extra.push(live);
    live.send({ type: 'watch', projectId: 'P-24117' });
    await live.next((m) => m.type === 'watching');

    const { data } = await callTool(assistant, 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });
    assert.equal(data.status, 'awaiting_confirmation');
    assert.equal((await other.get(`/api/proposals/${data.proposalId}`, stack.tokens.partner)).status, 404, "not another user's");

    const confirmed = await other.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, {});
    assert.equal(confirmed.status, 200);
    assert.equal((await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, {})).status, 404, 'used once');

    const change = await live.next((m) => m.type === 'project_changed');
    assert.deepEqual(change.itemIds, ['DRV-03']);
    const project = (await stack.get(PROJECT, stack.tokens.sales)).body;
    assert.equal(project.version, 2, 'this replica sees the write made on the other');
    assert.equal(project.items.find((i: { id: string }) => i.id === 'DRV-03').variantCode, confirmed.body.item.variantCode);
  });

  it('two re-sizes of the same item at once on two replicas: one wins, the other is a conflict', async () => {
    stack = await startStack();
    const other = await stack.replica();
    const results = await Promise.all([
      stack.post(`${PROJECT}/items/DRV-01/resize`, stack.tokens.sales, { loadPercent: 120, itemRev: 1 }),
      other.post(`${PROJECT}/items/DRV-01/resize`, stack.tokens.sales, { loadPercent: 80, itemRev: 1 }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await other.get(PROJECT, stack.tokens.sales)).body.version, 2);
  });

  it('starts without Redis, on the memory backup, and says so without the password', async () => {
    const messages: string[] = [];
    const state = await createSharedState({ redisUrl: NO_REDIS, onError: (message) => messages.push(message) });
    extra.push(state);
    assert.equal(state.kind, 'redis');
    assert.equal(state.connected(), false);
    assert.ok(messages.some((m) => m.includes('redis://user:***@127.0.0.1:1')), messages.join('\n'));
    assert.ok(!messages.some((m) => m.includes('secret')));

    const kv = state.keyValue('t');
    await kv.set('k', 'v', 1000);
    assert.equal(await kv.take('k'), 'v');
    assert.equal(await kv.take('k'), undefined);
    const cache = state.cache<number>('t', { freshMs: 1000, maxStaleMs: 1000 });
    await cache.set('k', 7, Date.now());
    assert.equal((await cache.get('k'))?.value, 7);
  });

  it('without Redis, each replica keeps to its share of a rate limit', async () => {
    const state = await createSharedState({ redisUrl: NO_REDIS, replicas: 2 });
    extra.push(state);
    const limiter = new RateLimiter(20, state.slotClock('limit-test')); // 50 ms apart in all: 100 ms for each of 2 replicas
    const started = Date.now();
    const times: number[] = [];
    await Promise.all(Array.from({ length: 3 }, () => limiter.acquire('interactive', Date.now() + 2000).then(() => times.push(Date.now() - started))));
    assert.ok(times[2]! >= 190, `the 3rd slot came at ${times[2]} ms`);
  });

  it('a service whose Redis is down still serves the sidebar and proposals, and refuses only writes', async () => {
    stack = await startStack({ redisUrl: NO_REDIS });
    const health = (await stack.get('/health')).body;
    assert.equal(health.status, 'degraded');
    assert.match(health.state, /memory backup/);

    const sidebar = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.deepEqual(
      Object.fromEntries(Object.entries(sidebar.body.sections).map(([id, section]: [string, any]) => [id, section.status])),
      { catalogue: 'ok', documents: 'ok', pricing: 'ok', sizing: 'ok' },
    );

    const resize = await stack.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(resize.status, 503);
    assert.equal(resize.body.error, 'store_unavailable');
    assert.equal(resize.headers['retry-after'], '2');

    const assistant = await mcpClient(stack, stack.tokens.sales);
    extra.push(assistant);
    const { data } = await callTool(assistant, 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });
    assert.equal(data.status, 'awaiting_confirmation');
    assert.equal((await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, {})).status, 503);
    assert.equal((await stack.get(`/api/proposals/${data.proposalId}`, stack.tokens.sales)).status, 200, 'kept, to confirm later');
  });

  it('when Redis goes away mid-run, replicas carry on with their backup, then go back to Redis', { skip: !REDIS_URL && 'set REDIS_URL to run' }, async () => {
    const proxy = await startProxy(REDIS_URL!);
    extra.push(proxy);
    stack = await startStack({ redisUrl: proxy.url });
    const other = await stack.replica();
    assert.equal((await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales)).body.sections.sizing.status, 'ok');
    assert.equal(stack.sizing.calls, 1);

    await proxy.cut();
    await eventually(async () => (await stack.get('/health')).body.status === 'degraded', 3000, 'degraded health');
    const here = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(here.body.sections.sizing.status, 'ok');
    assert.equal(stack.sizing.calls, 1, 'this replica still had the result in its backup');
    const there = await other.get(`${PROJECT}/items/DRV-04/sidebar`, stack.tokens.sales);
    assert.equal(there.body.sections.sizing.status, 'ok');
    assert.equal(stack.sizing.calls, 2, 'the other replica asked the tool itself');
    assert.equal((await other.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 })).status, 503);

    await proxy.restore();
    for (const replica of [stack, other]) {
      await eventually(async () => (await replica.get('/health')).body.status === 'ok', 8000, 'Redis coming back');
    }
    await sleep(100);
    assert.equal((await other.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 })).status, 200);
    assert.equal((await stack.get(PROJECT, stack.tokens.sales)).body.version, 2, 'shared again');
  });

  it('in Redis, every key has the stack prefix and no token is ever stored', { skip: !REDIS_URL && 'set REDIS_URL to run' }, async () => {
    stack = await startStack();
    await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    await stack.get(`${PROJECT}/bom`, stack.tokens.sales);
    const assistant = await mcpClient(stack, stack.tokens.sales);
    extra.push(assistant);
    await callTool(assistant, 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });

    const redis = createClient({ url: REDIS_URL });
    await redis.connect();
    extra.push(redis);
    const keys: string[] = [];
    for await (const batch of redis.scanIterator({ MATCH: `${stack.prefix}*`, COUNT: 100 })) keys.push(...[batch].flat());
    const has = (part: string) => keys.some((k) => k.startsWith(`${stack.prefix}${part}`));
    for (const part of ['cache:sizing:results:', 'cache:catalogue:variants:', 'cache:documents:lists:', 'project:', 'proposal:']) {
      assert.ok(has(part), `a ${part} key`);
    }
    for (const key of keys) {
      const type = await redis.type(key);
      const value = type === 'string' ? await redis.get(key) : JSON.stringify(await redis.hGetAll(key));
      assert.ok(!/eyJ[\w-]+\.eyJ/.test(value ?? ''), `no token in ${key}`);
    }
  });
});
