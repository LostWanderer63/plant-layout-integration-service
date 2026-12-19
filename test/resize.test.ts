// The re-size flow: sizing, the variant and 3D model change on the item, and
// the BOM change; and every way it can refuse without changing anything.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { allKeys, PROJECT, type Stack, startStack } from './helpers.ts';

const RESIZE = `${PROJECT}/items/DRV-03/resize`;

async function drv03(stack: Stack) {
  const project = await stack.get(PROJECT, stack.tokens.sales);
  return project.body.items.find((i: { id: string }) => i.id === 'DRV-03');
}

describe('re-size', () => {
  let stack: Stack;
  afterEach(() => stack.close());

  it('a higher load moves the drive to a larger frame: variant, model and BOM change together', async () => {
    stack = await startStack();
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(res.status, 200);
    const body = res.body;

    assert.equal(body.changed, true);
    assert.deepEqual(body.previous, { variantCode: 'XD500-R7-090-4', modelId: 'xd500-r7' });
    assert.equal(body.item.id, 'DRV-03', 'the item keeps its identity');
    assert.equal(body.item.variantCode, 'XD500-R8-110-4');
    assert.equal(body.item.modelId, 'xd500-r8');
    assert.equal(body.item.rev, 2);
    assert.deepEqual(body.item.sizingInput, { motorPowerKw: 75, voltage: 400, loadPercent: 130 });
    assert.equal(body.model.id, 'xd500-r8');
    assert.deepEqual(body.model.lods.map((l: { level: number }) => l.level), [0, 1, 2]);
    assert.equal(body.sizing.frame, 'R8');
    assert.equal(body.sizing.utilisationPercent, 89);

    assert.deepEqual(body.bomChange.lines, [
      { variantCode: 'XD500-R7-090-4', quantityBefore: 2, quantityAfter: 1 },
      { variantCode: 'XD500-R8-110-4', quantityBefore: 0, quantityAfter: 1 },
    ]);
    const price = body.bomChange.price;
    assert.equal(price.status, 'ok');
    assert.equal(price.currency, 'EUR');
    assert.ok(price.unitPriceAfter > price.unitPriceBefore);
    assert.equal(price.difference, Math.round((price.unitPriceAfter - price.unitPriceBefore) * 100) / 100);

    // The layout, the BOM and the sidebar all agree afterwards.
    assert.equal((await drv03(stack)).variantCode, 'XD500-R8-110-4');
    const bom = await stack.get(`${PROJECT}/bom`, stack.tokens.sales);
    const quantities = Object.fromEntries(bom.body.lines.map((l: { variantCode: string; quantity: number }) => [l.variantCode, l.quantity]));
    assert.equal(quantities['XD500-R7-090-4'], 1);
    assert.equal(quantities['XD500-R8-110-4'], 1);
    assert.equal(bom.body.version, 2);
    const sidebar = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(sidebar.body.sections.catalogue.data.code, 'XD500-R8-110-4');
    assert.equal(sidebar.body.sections.sizing.data.matchesLayout, true);
  });

  it('a small change that keeps the variant only stores the new motor data', async () => {
    stack = await startStack();
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 105 });
    assert.equal(res.status, 200);
    assert.equal(res.body.changed, false);
    assert.deepEqual(res.body.bomChange, { lines: [] });
    const item = await drv03(stack);
    assert.equal(item.variantCode, 'XD500-R7-090-4');
    assert.equal(item.sizingInput.loadPercent, 105);
  });

  it('sizing failing: 503 and nothing changes', async () => {
    stack = await startStack({ sizing: { failureRate: 1 } });
    const before = await drv03(stack);
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'sizing_unavailable');
    assert.deepEqual(await drv03(stack), before);
  });

  it('sizing in its maintenance window: 503 with Retry-After', async () => {
    stack = await startStack({ sizing: { down: true } });
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(res.status, 503);
    assert.equal(res.headers['retry-after'], '3600');
  });

  it('sizing slower than the re-size budget: 504 and nothing changes', async () => {
    stack = await startStack({
      sizing: { latencyMs: [400, 400] },
      config: (c) => {
        c.resizeBudgetMs = 150;
      },
    });
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(res.status, 504);
    assert.equal((await drv03(stack)).variantCode, 'XD500-R7-090-4');
  });

  it('the catalogue failing for the new variant: 503 and nothing changes', async () => {
    stack = await startStack({ catalogue: { failureRate: 1 } });
    const res = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(res.status, 503);
    assert.equal(res.body.error, 'catalogue_unavailable');
    assert.equal((await drv03(stack)).variantCode, 'XD500-R7-090-4');
  });

  it('a load no drive can carry: 422 with the sizing tool\'s reason', async () => {
    stack = await startStack();
    const res = await stack.post(RESIZE, stack.tokens.sales, { motorPowerKw: 400 });
    assert.equal(res.status, 422);
    assert.equal(res.body.error, 'no_variant');
    assert.match(res.body.message, /400 kW/);
  });

  it('refuses a cabinet, bad input and unknown fields', async () => {
    stack = await startStack();
    const cabinet = await stack.post(`${PROJECT}/items/CAB-01/resize`, stack.tokens.sales, { loadPercent: 120 });
    assert.equal(cabinet.status, 422);
    assert.equal(cabinet.body.error, 'not_a_drive');
    assert.equal((await stack.post(RESIZE, stack.tokens.sales, { loadPercent: -5 })).status, 400);
    assert.equal((await stack.post(RESIZE, stack.tokens.sales, { load: 130 })).status, 400);
    assert.equal((await stack.post(RESIZE, stack.tokens.sales, {})).status, 400);
  });

  it('a stale item revision is a conflict (409), not a lost update', async () => {
    stack = await startStack();
    assert.equal((await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 130, itemRev: 1 })).status, 200);
    const late = await stack.post(RESIZE, stack.tokens.sales, { loadPercent: 150, itemRev: 1 });
    assert.equal(late.status, 409);
    assert.equal((await drv03(stack)).sizingInput.loadPercent, 130);
  });

  it('a channel partner can re-size, and the answer carries no price', async () => {
    stack = await startStack();
    const res = await stack.post(RESIZE, stack.tokens.partner, { loadPercent: 130 });
    assert.equal(res.status, 200);
    assert.equal(res.body.changed, true);
    assert.equal(res.body.bomChange.lines.length, 2);
    for (const field of ['price', 'unitPrice', 'unitPriceAfter', 'currency']) {
      assert.ok(!allKeys(res.body).has(field), `no "${field}"`);
    }
    assert.equal(stack.pricing.calls, 0);
  });
});
