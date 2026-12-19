// Who may see prices, decided on the server from the token's role claim, and
// the token checks themselves.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { startIssuer } from '../mocks/issuer.ts';
import { allKeys, PROJECT, type Stack, startStack } from './helpers.ts';

const PRICE_FIELDS = ['unitPrice', 'lineTotal', 'total', 'currency', 'leadTimeDays', 'validUntil', 'price', 'longestLeadTime'];

describe('entitlements', () => {
  let stack: Stack;
  afterEach(() => stack.close());

  it('a channel partner gets "not_permitted" for pricing, and the ERP is never called', async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.partner);
    assert.equal(res.status, 200);
    assert.equal(res.body.sections.pricing.status, 'not_permitted');
    assert.equal(res.body.sections.catalogue.status, 'ok');
    assert.equal(stack.pricing.calls, 0);
    const keys = allKeys(res.body);
    for (const field of PRICE_FIELDS) assert.ok(!keys.has(field), `no "${field}" in the response`);
  });

  it("a channel partner's BOM has quantities but no price field anywhere", async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/bom`, stack.tokens.partner);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.pricing, { status: 'not_permitted' });
    assert.equal(res.body.lines.length, 6);
    const drives = res.body.lines.find((l: { variantCode: string }) => l.variantCode === 'XD500-R7-090-4');
    assert.equal(drives.quantity, 2);
    assert.deepEqual(drives.itemIds, ['DRV-03', 'DRV-04']);
    const keys = allKeys(res.body);
    for (const field of PRICE_FIELDS) assert.ok(!keys.has(field), `no "${field}" in the BOM`);
    assert.equal(stack.pricing.calls, 0);
  });

  it("a sales engineer's BOM is priced from their own country's price list", async () => {
    stack = await startStack();
    const de = await stack.get(`${PROJECT}/bom`, stack.tokens.sales);
    assert.equal(de.body.pricing.status, 'ok');
    assert.equal(de.body.pricing.currency, 'EUR');
    assert.equal(de.body.pricing.complete, true);
    const sum = de.body.lines.reduce((total: number, l: { price: { lineTotal: number } }) => total + l.price.lineTotal, 0);
    assert.equal(de.body.pricing.total, Math.round(sum * 100) / 100);
    assert.deepEqual(de.body.pricing.longestLeadTime, { days: 28, variantCode: 'SP100-S1', itemIds: ['PNL-S1'] });

    // Same variants straight after: the cached EUR quotes must not leak into the US list.
    const us = await stack.get(`${PROJECT}/bom`, stack.tokens.salesUS);
    assert.equal(us.body.pricing.currency, 'USD');
    assert.notEqual(us.body.pricing.total, de.body.pricing.total);
  });

  it('an administrator sees prices', async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/items/PNL-S1/sidebar`, stack.tokens.admin);
    assert.equal(res.body.sections.pricing.status, 'ok');
    assert.equal(res.body.sections.pricing.data.currency, 'GBP');
  });

  it("the document library's own permissions hold, and one user's list is never served to another", async () => {
    stack = await startStack();
    const internal = 'XD500 service manual (internal)';
    const titles = (res: { body: any }) => res.body.sections.documents.data.documents.map((d: { title: string }) => d.title);

    const sales = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.ok(titles(sales).includes(internal));
    const partner = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.partner);
    assert.ok(!titles(partner).includes(internal), "not from the sales engineer's cached list");
    assert.equal(stack.documents.calls, 2, 'asked once per user');

    await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(stack.documents.calls, 2, "the sales engineer's own list came from the cache");
  });

  it('a BOM with the ERP down is still returned, with each line saying so', async () => {
    stack = await startStack({ pricing: { down: true } });
    const res = await stack.get(`${PROJECT}/bom`, stack.tokens.sales);
    assert.equal(res.status, 200);
    assert.equal(res.body.pricing.status, 'unavailable');
    for (const line of res.body.lines) assert.equal(line.price.status, 'unavailable');
  });
});

describe('tokens', () => {
  let stack: Stack;
  afterEach(() => stack.close());

  const claims = { sub: 'u-1', name: 'Someone', role: 'sales_engineer', country: 'DE' };
  const bom = `${PROJECT}/bom`;

  it('refuses a request without a token', async () => {
    stack = await startStack();
    const res = await stack.get(bom);
    assert.equal(res.status, 401);
    assert.equal(res.headers['www-authenticate'], 'Bearer');
  });

  it('refuses an expired token', async () => {
    stack = await startStack();
    const token = await stack.issuer.issue(claims, { expiresAt: Math.floor(Date.now() / 1000) - 120 });
    const res = await stack.get(bom, token);
    assert.equal(res.status, 401);
    assert.match(res.body.message, /expired/);
  });

  it('refuses a token for another audience', async () => {
    stack = await startStack();
    const res = await stack.get(bom, await stack.issuer.issue(claims, { audience: 'some-other-api' }));
    assert.equal(res.status, 401);
    assert.match(res.body.message, /"aud"/);
  });

  it('refuses a token from another issuer', async () => {
    stack = await startStack();
    const res = await stack.get(bom, await stack.issuer.issue(claims, { issuer: 'https://evil.example' }));
    assert.equal(res.status, 401);
    assert.match(res.body.message, /"iss"/);
  });

  it('refuses a token signed with a key that is not the issuer\'s', async () => {
    stack = await startStack();
    const impostor = await startIssuer();
    try {
      const forged = await impostor.issue(claims, { issuer: stack.issuer.url }); // right "iss", wrong key
      const res = await stack.get(bom, forged);
      assert.equal(res.status, 401);
      assert.match(res.body.message, /not signed by the issuer/);
    } finally {
      await impostor.close();
    }
  });

  it('refuses a token with an unknown role, and garbage', async () => {
    stack = await startStack();
    const unknownRole = await stack.get(bom, await stack.issuer.issue({ ...claims, role: 'superuser' }));
    assert.equal(unknownRole.status, 401);
    assert.match(unknownRole.body.message, /role/);
    assert.equal((await stack.get(bom, 'not.a.token')).status, 401);
  });
});
