// The sidebar endpoint: partial results when systems fail, are slow or are
// rate limited, always within the 1 s budget.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { catalogueSystem } from '../src/adapters/catalogue.ts';
import { pricingSystem } from '../src/adapters/pricing.ts';
import { sizingSystem } from '../src/adapters/sizing.ts';
import { settingsFor } from '../src/config.ts';
import { PROJECT, sleep, type Stack, startStack } from './helpers.ts';

const DRV03 = `${PROJECT}/items/DRV-03/sidebar`;

describe('sidebar', () => {
  let stack: Stack;
  afterEach(() => stack.close());

  it('fills every section for a drive when all systems answer', async () => {
    stack = await startStack();
    const res = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(res.status, 200);
    const { catalogue, sizing, pricing, documents } = res.body.sections;

    assert.equal(catalogue.status, 'ok');
    assert.equal(catalogue.data.code, 'XD500-R7-090-4');
    assert.equal(catalogue.data.frame, 'R7');
    assert.equal(catalogue.data.model.id, 'xd500-r7');
    assert.equal(catalogue.data.model.lods.length, 3);

    assert.equal(sizing.status, 'ok');
    assert.deepEqual(sizing.data.input, { motorPowerKw: 75, voltage: 400, loadPercent: 100 });
    assert.equal(sizing.data.variantCode, 'XD500-R7-090-4');
    assert.equal(sizing.data.utilisationPercent, 83);
    assert.equal(sizing.data.matchesLayout, true);

    assert.equal(pricing.status, 'ok');
    assert.equal(pricing.data.currency, 'EUR');
    assert.equal(typeof pricing.data.unitPrice, 'number');
    assert.ok(Date.parse(pricing.data.validUntil) > Date.now());

    assert.equal(documents.status, 'ok');
    const titles = documents.data.documents.map((d: { title: string }) => d.title);
    assert.ok(titles.includes('XD500 frame R7 wiring diagram'));
    assert.ok(!titles.includes('XD500 frame R8 wiring diagram'), 'only the drawings for this frame');
    assert.ok(documents.data.documents.every((d: { url: string }) => /[?&]signature=/.test(d.url)), 'signed links');
  });

  it('has no sizing section for a cabinet', async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/items/CAB-01/sidebar`, stack.tokens.sales);
    assert.deepEqual(Object.keys(res.body.sections).sort(), ['catalogue', 'documents', 'pricing']);
  });

  it('sizing failing: the other sections still arrive, and sizing says why', async () => {
    stack = await startStack({ sizing: { failureRate: 1 } });
    const res = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(res.status, 200);
    const { catalogue, sizing, pricing } = res.body.sections;
    assert.equal(catalogue.status, 'ok');
    assert.equal(pricing.status, 'ok');
    assert.equal(sizing.status, 'unavailable');
    assert.equal(sizing.reason, 'upstream_error');
    assert.equal(sizing.data, undefined);
    assert.ok(res.ms < 1000, `took ${res.ms} ms`);
  });

  it('every system down: still 200, with every section unavailable, within the budget', async () => {
    stack = await startStack({
      catalogue: { down: true },
      sizing: { down: true },
      pricing: { down: true },
      documents: { down: true },
    });
    const res = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(res.status, 200);
    for (const section of Object.values<{ status: string }>(res.body.sections)) assert.equal(section.status, 'unavailable');
    assert.ok(res.ms < 1000, `took ${res.ms} ms`);
  });

  it('slow sizing: the sidebar answers within 1 s, and the late result is ready next time', async () => {
    stack = await startStack({ sizing: { latencyMs: [1500, 1500] } });
    const first = await stack.get(DRV03, stack.tokens.sales);
    assert.ok(first.ms < 1000, `took ${first.ms} ms`);
    assert.equal(first.body.sections.catalogue.status, 'ok');
    assert.equal(first.body.sections.sizing.status, 'unavailable');
    assert.equal(first.body.sections.sizing.reason, 'timeout');
    assert.equal(first.body.sections.sizing.pending, true, 'the run is still going');

    await sleep(800); // the run that started with the first request finishes meanwhile
    const second = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(second.body.sections.sizing.status, 'ok');
    assert.equal(second.body.sections.sizing.pending, undefined);
    assert.ok(second.ms < 200, `took ${second.ms} ms`);
    assert.equal(stack.sizing.calls, 1, 'one sizing run served both requests');
  });

  it('serves stale data, marked stale, when a system fails after the fresh period', async () => {
    stack = await startStack({
      config: (c) => {
        settingsFor(c, catalogueSystem).cache.freshMs = 50;
        settingsFor(c, pricingSystem).cache.freshMs = 50;
      },
    });
    const first = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(first.body.sections.pricing.status, 'ok');
    await sleep(80);
    stack.catalogue.behaviour.failureRate = 1;
    stack.pricing.behaviour.failureRate = 1;

    const second = await stack.get(DRV03, stack.tokens.sales);
    const { catalogue, pricing } = second.body.sections;
    assert.equal(catalogue.status, 'stale');
    assert.equal(catalogue.data.code, 'XD500-R7-090-4');
    assert.equal(pricing.status, 'stale');
    assert.equal(pricing.data.unitPrice, first.body.sections.pricing.data.unitPrice);
    assert.equal(pricing.asOf, first.body.sections.pricing.asOf, 'asOf says how old the data is');
  });

  it('circuit breaker: after repeated sizing failures, calls stop reaching the tool, then recover', async () => {
    stack = await startStack({
      sizing: { failureRate: 1 },
      config: (c) => {
        settingsFor(c, sizingSystem).breaker = { failureThreshold: 3, openMs: 300 };
      },
    });
    for (let i = 0; i < 5 && (await stack.deps.systems.get(sizingSystem).breaker.state()) !== 'open'; i++) {
      await stack.get(DRV03, stack.tokens.sales);
    }
    assert.equal((await stack.get('/health')).body.systems.sizing.circuit, 'open');

    const callsBefore = stack.sizing.calls;
    const blocked = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(blocked.body.sections.sizing.status, 'unavailable');
    assert.equal(blocked.body.sections.sizing.reason, 'circuit_open');
    assert.ok(blocked.body.sections.sizing.retryAfterMs > 0);
    assert.equal(stack.sizing.calls, callsBefore, 'the tool was not called');
    assert.ok(blocked.ms < 100, `fails fast: ${blocked.ms} ms`);

    stack.sizing.behaviour.failureRate = 0;
    await sleep(320);
    const recovered = await stack.get(DRV03, stack.tokens.sales);
    assert.equal(recovered.body.sections.sizing.status, 'ok');
    assert.equal((await stack.get('/health')).body.systems.sizing.circuit, 'closed');
  });

  it('never sends the ERP more than 5 requests a second, and falls back instead of waiting', async () => {
    stack = await startStack();
    const users = [stack.tokens.sales, stack.tokens.salesUS, stack.tokens.admin];
    const items = ['CAB-01', 'DRV-01', 'DRV-02', 'DRV-03', 'CAB-02', 'PNL-S1'];
    // 18 different quotes (6 variants × 3 price lists) asked for at the same moment.
    const all = await Promise.all(
      users.flatMap((token) => items.map((item) => stack.get(`${PROJECT}/items/${item}/sidebar`, token))),
    );
    const statuses = all.map((res) => res.body.sections.pricing);
    assert.ok(statuses.some((p) => p.status === 'ok'));
    assert.ok(statuses.some((p) => p.status === 'unavailable' && p.reason === 'rate_limited'));
    for (const res of all) assert.ok(res.ms < 1000, `took ${res.ms} ms`);
    assert.equal(stack.pricing.rejected, 0, 'the ERP never had to answer 429');
    assert.ok(stack.pricing.busiestSecond() <= 5, `busiest second: ${stack.pricing.busiestSecond()}`);
  });

  it('404 for an unknown item', async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/items/DRV-99/sidebar`, stack.tokens.sales);
    assert.equal(res.status, 404);
  });
});
