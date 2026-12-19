// Token exchange (RFC 8693): systems that act as the user get a token made for
// them, never the user's workspace token. Exchanged tokens are cached in memory
// per user and system, and never outlive the user's own.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { PROJECT, type Stack, startStack } from './helpers.ts';

describe('token exchange', () => {
  let stack: Stack;
  afterEach(() => stack.close());

  it('sizing and the document library each get a token for themselves, on behalf of the user', async () => {
    stack = await startStack();
    const res = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(res.body.sections.sizing.status, 'ok');
    assert.equal(res.body.sections.documents.status, 'ok');
    for (const [mock, audience] of [[stack.sizing, 'sizing-api'], [stack.documents, 'documents-api']] as const) {
      const caller = mock.lastCaller!;
      assert.equal(caller.aud, audience);
      assert.equal(caller.sub, 'u-sales-de');
      assert.equal(caller.role, 'sales_engineer');
      assert.deepEqual(caller.act, { sub: 'integration-service' }, 'the service is named as the one acting');
      assert.ok(caller.exp! - caller.iat! <= 300, 'short-lived');
    }
  });

  it("the systems refuse the user's workspace token itself", async () => {
    stack = await startStack();
    const headers = { authorization: `Bearer ${stack.tokens.sales}`, 'content-type': 'application/json' };
    const sizing = await fetch(`${stack.sizing.url}/v2/sizing-runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ motorPowerKw: 75, voltage: 400, loadPercent: 100 }),
    });
    assert.equal(sizing.status, 401);
    const documents = await fetch(`${stack.documents.url}/v1/documents?variant=XD500-R7-090-4`, { headers });
    assert.equal(documents.status, 401);
  });

  it('exchanges once per user and system, then reuses the token', async () => {
    stack = await startStack();
    await stack.get(`${PROJECT}/items/DRV-01/sidebar`, stack.tokens.sales);
    await stack.get(`${PROJECT}/items/DRV-02/sidebar`, stack.tokens.sales); // new sizing input, new variant: both systems called again
    assert.equal(stack.sizing.calls, 2);
    assert.equal(stack.issuer.exchanges, 2, 'one for sizing-api, one for documents-api');
    await stack.get(`${PROJECT}/items/DRV-01/sidebar`, stack.tokens.partner);
    assert.equal(stack.issuer.exchanges, 3, 'the partner needs a documents token of their own; sizing came from the cache');
  });

  it("an exchanged token never outlives the user's own", async () => {
    stack = await startStack();
    const exp = Math.floor(Date.now() / 1000) + 60;
    const token = await stack.issuer.issue(
      { sub: 'u-brief', name: 'Brief', role: 'sales_engineer', country: 'DE' },
      { expiresAt: exp },
    );
    await stack.get(`${PROJECT}/items/DRV-03/sidebar`, token);
    assert.ok(stack.sizing.lastCaller!.exp! <= exp);
  });

  it('when the identity provider refuses, those sections say so, the others load, and a re-size is refused', async () => {
    stack = await startStack({ config: (c) => (c.clientSecret = 'not-the-secret') });
    const res = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    assert.equal(res.body.sections.catalogue.status, 'ok');
    assert.equal(res.body.sections.pricing.status, 'ok', 'the ERP uses a service account, not the user');
    for (const id of ['sizing', 'documents']) {
      assert.equal(res.body.sections[id].status, 'unavailable');
      assert.equal(res.body.sections[id].reason, 'unauthorized');
    }
    assert.equal(stack.sizing.calls, 0);

    const resize = await stack.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.sales, { loadPercent: 130 });
    assert.equal(resize.status, 403);
    assert.equal(resize.body.error, 'not_permitted');
  });
});
