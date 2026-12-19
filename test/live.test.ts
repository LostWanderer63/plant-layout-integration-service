// The live channel (a WebSocket at /live): late sidebar sections reach the open
// workspace by themselves, and so do changes to the projects it watches, made
// on any replica or in the host.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { sizingSystem } from '../src/adapters/sizing.ts';
import { settingsFor } from '../src/config.ts';
import { signHostNotice } from '../src/webhook.ts';
import { allKeys, LiveClient, PROJECT, type Replica, sleep, type Stack, startStack, WEBHOOK_SECRET } from './helpers.ts';

const PRICE_FIELDS = ['unitPrice', 'lineTotal', 'total', 'currency', 'leadTimeDays', 'validUntil', 'price'];

// Selects an item and returns every message of that selection, up to selection_done.
async function select(live: LiveClient, itemId: string, timeoutMs = 5000) {
  const from = live.messages.length;
  live.send({ type: 'select', projectId: 'P-24117', itemId });
  const done = await live.next((m) => m.type === 'selection_done', timeoutMs, from);
  return live.messages.slice(from).filter((m) => m.message.selection === done.selection);
}

const sectionsOf = (messages: { message: any; ms: number }[], id: string) =>
  messages.filter((m) => m.message.type === 'section' && m.message.id === id);

function postNotice(replica: Replica, body: string, signature?: string) {
  return replica.app.inject({
    method: 'POST',
    url: '/webhooks/host',
    headers: { 'content-type': 'application/json', ...(signature ? { 'x-host-signature': signature } : {}) },
    payload: body,
  });
}

describe('live channel: the sidebar', () => {
  let stack: Stack;
  let clients: LiveClient[] = [];
  const open = async (token?: string, replica: Replica = stack) => {
    const live = await LiveClient.open(replica, token);
    clients.push(live);
    return live;
  };
  afterEach(async () => {
    for (const live of clients) live.close();
    clients = [];
    await stack.close();
  });

  it('a slow sizing run reaches the open workspace when it completes', async () => {
    stack = await startStack({ sizing: { latencyMs: [1500, 1500] } });
    const live = await open(stack.tokens.sales);
    const sentAt = live.elapsed();
    const messages = await select(live, 'DRV-03');
    const at = (m: { ms: number }) => m.ms - sentAt;

    assert.equal(messages[0]!.message.type, 'item');
    assert.equal(messages[0]!.message.item.id, 'DRV-03');
    for (const id of ['catalogue', 'pricing', 'documents']) {
      const [only, ...more] = sectionsOf(messages, id);
      assert.equal(only!.message.section.status, 'ok');
      assert.ok(at(only!) < 500, `${id} arrived after ${at(only!)} ms, without waiting for sizing`);
      assert.equal(more.length, 0);
    }

    const [first, second, ...more] = sectionsOf(messages, 'sizing');
    assert.equal(more.length, 0);
    assert.equal(first!.message.section.status, 'unavailable');
    assert.equal(first!.message.section.reason, 'timeout');
    assert.equal(first!.message.section.pending, true);
    assert.ok(at(first!) < 1100, `the budget held (950 ms, plus delivery): ${at(first!)} ms`);
    assert.equal(second!.message.section.status, 'ok');
    assert.equal(second!.message.section.data.variantCode, 'XD500-R7-090-4');
    assert.equal(second!.message.section.pending, undefined);
    assert.ok(at(second!) >= 1400, `sent when the run finished: ${at(second!)} ms`);

    assert.equal(messages.at(-1)!.message.type, 'selection_done');
    assert.equal(stack.sizing.calls, 1);
  });

  it('when every system is quick, each section comes once, then selection_done', async () => {
    stack = await startStack();
    const messages = await select(await open(stack.tokens.sales), 'DRV-03');
    assert.deepEqual(messages.map((m) => m.message.type), ['item', 'section', 'section', 'section', 'section', 'selection_done']);
    assert.ok(messages.every((m) => m.message.section?.pending === undefined));
  });

  it('shows stale data at once, then the fresh answer when it comes', async () => {
    stack = await startStack({
      config: (c) => {
        settingsFor(c, sizingSystem).cache.freshMs = 50;
      },
    });
    await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales); // a quick first run fills the cache
    await sleep(80);
    stack.sizing.behaviour.latencyMs = [1300, 1300];

    const [first, second] = sectionsOf(await select(await open(stack.tokens.sales), 'DRV-03'), 'sizing');
    assert.equal(first!.message.section.status, 'stale');
    assert.equal(first!.message.section.data.variantCode, 'XD500-R7-090-4', 'the last known answer, to show meanwhile');
    assert.equal(first!.message.section.pending, true);
    assert.equal(second!.message.section.status, 'ok');
    assert.ok(Date.parse(second!.message.section.asOf) > Date.parse(first!.message.section.asOf));
  });

  it('a late answer that turns out to be a failure ends the wait too', async () => {
    stack = await startStack({ sizing: { latencyMs: [1200, 1200], failureRate: 1 } });
    const [first, second] = sectionsOf(await select(await open(stack.tokens.sales), 'DRV-03'), 'sizing');
    assert.equal(first!.message.section.pending, true);
    assert.equal(second!.message.section.status, 'unavailable');
    assert.equal(second!.message.section.reason, 'upstream_error');
    assert.equal(second!.message.section.pending, undefined);
  });

  it('a new selection replaces the old one; the old run still fills the cache', async () => {
    stack = await startStack({ sizing: { latencyMs: [1200, 1200] } });
    const live = await open(stack.tokens.sales);
    live.send({ type: 'select', projectId: 'P-24117', itemId: 'DRV-03' });
    const old = await live.next((m) => m.type === 'item');
    await sleep(300);
    const cabinet = await select(live, 'CAB-01');
    assert.equal(cabinet[0]!.message.item.id, 'CAB-01');
    assert.ok(cabinet[0]!.message.selection > old.selection);

    await sleep(1100);
    const fromOld = live.messages.filter((m) => m.message.selection === old.selection);
    assert.ok(!fromOld.some((m) => m.message.type === 'selection_done'), 'nothing more for a replaced selection');
    assert.ok(!fromOld.some((m) => m.message.id === 'sizing' && m.message.section.status === 'ok'));
    const later = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(later.body.sections.sizing.status, 'ok');
    assert.equal(stack.sizing.calls, 1);
  });

  it("a channel partner's live sidebar carries no prices", async () => {
    stack = await startStack();
    const messages = await select(await open(stack.tokens.partner), 'DRV-03');
    assert.equal(sectionsOf(messages, 'pricing')[0]!.message.section.status, 'not_permitted');
    const keys = allKeys(messages.map((m) => m.message));
    for (const field of PRICE_FIELDS) assert.ok(!keys.has(field), `no "${field}" anywhere`);
  });

  it('says what is wrong with a message, and keeps the connection', async () => {
    stack = await startStack();
    const live = await open(stack.tokens.sales);
    live.send({ type: 'select', projectId: 'P-24117', itemId: 'DRV-99' });
    assert.equal((await live.next((m) => m.type === 'error')).code, 'not_found');
    live.send({ type: 'dance' });
    assert.equal((await live.next((m) => m.type === 'error' && m.code === 'bad_message')).code, 'bad_message');
    live.send({ type: 'select', projectId: '../../etc', itemId: 'DRV-01' });
    await live.next((m) => m.type === 'error' && /select needs/.test(m.message));
    live.send({ type: 'ping' });
    await live.next((m) => m.type === 'pong');
  });
});

describe('live channel: sign-in', () => {
  let stack: Stack;
  let clients: LiveClient[] = [];
  const open = async (token?: string) => {
    const live = await LiveClient.open(stack, token);
    clients.push(live);
    return live;
  };
  afterEach(async () => {
    for (const live of clients) live.close();
    clients = [];
    await stack.close();
  });

  it('closes a connection that sends no token in time, or anything before it', async () => {
    stack = await startStack({ config: (c) => (c.live.authTimeoutMs = 150) });
    const silent = await open();
    assert.deepEqual(await silent.closed, { code: 4401, reason: 'no token in time' });
    const eager = await open();
    eager.send({ type: 'select', projectId: 'P-24117', itemId: 'DRV-01' });
    assert.equal((await eager.closed).code, 4401);
    assert.equal(eager.of('item').length, 0);
  });

  it("refuses a token that isn't valid, or is meant for another system", async () => {
    stack = await startStack();
    const forged = await open();
    forged.send({ type: 'auth', token: 'not.a.token' });
    assert.equal((await forged.closed).code, 4401);
    const sizingToken = await stack.issuer.issue(
      { sub: 'u-sales-de', name: 'Sales DE', role: 'sales_engineer', country: 'DE' },
      { audience: 'sizing-api' },
    );
    const misused = await open();
    misused.send({ type: 'auth', token: sizingToken });
    assert.equal((await misused.closed).code, 4401);
  });

  it('closes when the token expires, unless a fresh one came first', async () => {
    stack = await startStack();
    const claims = { sub: 'u-sales-de', name: 'Sales DE', role: 'sales_engineer', country: 'DE' };
    const shortLived = await stack.issuer.issue(claims, { expiresAt: Math.floor(Date.now() / 1000) + 2 });
    const expiring = await open(shortLived);
    const refreshed = await open(shortLived);
    refreshed.send({ type: 'auth', token: stack.tokens.sales });
    await refreshed.next((m) => m.type === 'ready', 3000, 1);

    assert.deepEqual(await expiring.closed, { code: 4401, reason: 'the token has expired' });
    await sleep(200);
    refreshed.send({ type: 'ping' });
    await refreshed.next((m) => m.type === 'pong');
  });

  it("refuses another user's token on a signed-in connection", async () => {
    stack = await startStack();
    const live = await open(stack.tokens.sales);
    live.send({ type: 'auth', token: stack.tokens.partner });
    assert.equal((await live.closed).code, 4403);
  });
});

describe('live channel: project changes', () => {
  let stack: Stack;
  let clients: LiveClient[] = [];
  const open = async (token: string, replica: Replica = stack) => {
    const live = await LiveClient.open(replica, token);
    clients.push(live);
    return live;
  };
  const watch = async (live: LiveClient) => {
    live.send({ type: 'watch', projectId: 'P-24117' });
    return live.next((m) => m.type === 'watching');
  };
  afterEach(async () => {
    for (const live of clients) live.close();
    clients = [];
    await stack.close();
  });

  it('a re-size on another replica reaches everyone watching the project, without prices', async () => {
    stack = await startStack();
    const other = await stack.replica();
    const sales = await open(stack.tokens.sales);
    const partner = await open(stack.tokens.partner);
    assert.equal((await watch(sales)).version, 1);
    await watch(partner);

    const resized = await other.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(resized.status, 200);

    for (const live of [sales, partner]) {
      const change = await live.next((m) => m.type === 'project_changed');
      assert.equal(change.projectId, 'P-24117');
      assert.equal(change.version, 2);
      assert.deepEqual(change.itemIds, ['DRV-03']);
      assert.equal(change.source, 'workspace');
      assert.equal(change.by.id, 'u-sales-de');
      for (const field of PRICE_FIELDS) assert.ok(!allKeys(change).has(field));
    }
  });

  it('a workspace that unwatches hears nothing more', async () => {
    stack = await startStack();
    const live = await open(stack.tokens.sales);
    await watch(live);
    live.send({ type: 'unwatch', projectId: 'P-24117' });
    await live.next((m) => m.type === 'unwatched');
    await stack.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 });
    await sleep(200);
    assert.equal(live.of('project_changed').length, 0);
  });

  it('refuses to watch a project that does not exist, or too many', async () => {
    stack = await startStack({ config: (c) => (c.live.maxWatched = 0) });
    const live = await open(stack.tokens.sales);
    live.send({ type: 'watch', projectId: 'P-404' });
    assert.equal((await live.next((m) => m.type === 'error')).code, 'not_found');
    live.send({ type: 'watch', projectId: 'P-24117' });
    assert.equal((await live.next((m) => m.type === 'error' && m.code !== 'not_found')).code, 'too_many');
  });

  it('a signed change notice from the host reaches watchers, once even if sent twice', async () => {
    stack = await startStack();
    const other = await stack.replica();
    const live = await open(stack.tokens.sales);
    await watch(live);

    const body = JSON.stringify({ id: 'evt-1', projectId: 'P-24117', version: 9, itemIds: ['CAB-02'] });
    const first = await postNotice(other, body, signHostNotice(WEBHOOK_SECRET, body));
    assert.equal(first.statusCode, 202);
    const change = await live.next((m) => m.type === 'project_changed');
    assert.deepEqual(
      { source: change.source, version: change.version, itemIds: change.itemIds },
      { source: 'host', version: 9, itemIds: ['CAB-02'] },
    );

    const retry = await postNotice(stack, body, signHostNotice(WEBHOOK_SECRET, body)); // the host retrying, to the other replica
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.json().duplicate, true);
    await sleep(200);
    assert.equal(live.of('project_changed').length, 1);
  });

  it('refuses a notice that is unsigned, signed with another secret, tampered with or too old', async () => {
    stack = await startStack();
    const live = await open(stack.tokens.sales);
    await watch(live);
    const body = JSON.stringify({ id: 'evt-2', projectId: 'P-24117', itemIds: ['DRV-01'] });
    const sixMinutesAgo = Math.floor(Date.now() / 1000) - 6 * 60;

    assert.equal((await postNotice(stack, body)).statusCode, 401);
    assert.equal((await postNotice(stack, body, signHostNotice('another-secret', body))).statusCode, 401);
    assert.equal((await postNotice(stack, body.replace('DRV-01', 'DRV-02'), signHostNotice(WEBHOOK_SECRET, body))).statusCode, 401);
    assert.equal((await postNotice(stack, body, signHostNotice(WEBHOOK_SECRET, body, sixMinutesAgo))).statusCode, 401);
    assert.equal((await postNotice(stack, '{"id":"evt-3"}', signHostNotice(WEBHOOK_SECRET, '{"id":"evt-3"}'))).statusCode, 400);
    await sleep(200);
    assert.equal(live.of('project_changed').length, 0);
  });

  it('the webhook is off without a secret', async () => {
    stack = await startStack({ config: (c) => (c.hostWebhookSecret = undefined) });
    const body = JSON.stringify({ id: 'evt-1', projectId: 'P-24117', itemIds: [] });
    assert.equal((await postNotice(stack, body, signHostNotice(WEBHOOK_SECRET, body))).statusCode, 404);
  });
});
