// The assistant's MCP tools, called with the official MCP client: they honour
// the caller's entitlements, and resize_item changes nothing until the user
// confirms its proposal in the workspace.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { Client } from '@modelcontextprotocol/client';
import { allKeys, callTool as call, mcpClient as connect, PROJECT, type Stack, startStack } from './helpers.ts';

const PRICE_FIELDS = ['unitPrice', 'lineTotal', 'total', 'currency', 'leadTimeDays', 'validUntil', 'price', 'longestLeadTime'];

async function drv03(stack: Stack) {
  const project = await stack.get(PROJECT, stack.tokens.sales);
  return { item: project.body.items.find((i: { id: string }) => i.id === 'DRV-03'), version: project.body.version };
}

describe('assistant tools (MCP)', () => {
  let stack: Stack;
  let clients: Client[] = [];
  const open = async (token: string) => {
    const client = await connect(stack, token);
    clients.push(client);
    return client;
  };
  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()));
    clients = [];
    await stack.close();
  });

  it('offers three tools, and only resize_item is not read-only', async () => {
    stack = await startStack();
    const { tools } = await (await open(stack.tokens.sales)).listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(byName).sort(), ['get_bom_cost', 'get_item_details', 'resize_item']);
    assert.equal(byName.get_bom_cost!.annotations?.readOnlyHint, true);
    assert.equal(byName.get_item_details!.annotations?.readOnlyHint, true);
    assert.equal(byName.resize_item!.annotations?.readOnlyHint, false);
    assert.deepEqual(byName.resize_item!.inputSchema.required, ['projectId', 'itemId']);
  });

  it('"What will this layout cost, and which item has the longest lead time?" for a sales engineer', async () => {
    stack = await startStack();
    const { isError, data } = await call(await open(stack.tokens.sales), 'get_bom_cost', { projectId: 'P-24117' });
    assert.equal(isError, false);
    assert.equal(data.pricing.status, 'ok');
    assert.equal(data.pricing.currency, 'EUR');
    assert.equal(data.pricing.complete, true);
    assert.ok(data.pricing.total > 0);
    assert.deepEqual(data.pricing.longestLeadTime, { days: 28, variantCode: 'SP100-S1', itemIds: ['PNL-S1'] });
  });

  it('the same question for a channel partner: no prices or lead times anywhere, and the ERP is never asked', async () => {
    stack = await startStack();
    const { data, text } = await call(await open(stack.tokens.partner), 'get_bom_cost', { projectId: 'P-24117' });
    assert.deepEqual(data.pricing, { status: 'not_permitted' });
    assert.equal(data.lines.length, 6);
    const keys = allKeys(JSON.parse(text));
    for (const field of PRICE_FIELDS) assert.ok(!keys.has(field), `no "${field}" in what the model reads`);
    assert.equal(stack.pricing.calls, 0);
  });

  it('get_item_details shows what the user may see, and no more', async () => {
    stack = await startStack();
    const forPartner = await call(await open(stack.tokens.partner), 'get_item_details', { projectId: 'P-24117', itemId: 'DRV-03' });
    assert.equal(forPartner.data.sections.pricing.status, 'not_permitted');
    const partnerDocs = forPartner.data.sections.documents.data.documents.map((d: { title: string }) => d.title);
    assert.ok(!partnerDocs.includes('XD500 service manual (internal)'), 'the library hides it from this role');

    const forSales = await call(await open(stack.tokens.sales), 'get_item_details', { projectId: 'P-24117', itemId: 'DRV-03' });
    assert.equal(forSales.data.sections.pricing.status, 'ok');
    assert.equal(forSales.data.sections.sizing.data.frame, 'R7');
    const salesDocs = forSales.data.sections.documents.data.documents.map((d: { title: string }) => d.title);
    assert.ok(salesDocs.includes('XD500 service manual (internal)'));
  });

  it('resize_item only proposes; the change happens when the user confirms in the workspace', async () => {
    stack = await startStack();
    const before = await drv03(stack);
    const proposal = await call(await open(stack.tokens.sales), 'resize_item', {
      projectId: 'P-24117',
      itemId: 'DRV-03',
      loadPercent: 130,
    });
    assert.equal(proposal.isError, false);
    assert.equal(proposal.data.status, 'awaiting_confirmation');
    assert.deepEqual(proposal.data.to, { variantCode: 'XD500-R8-110-4', modelId: 'xd500-r8' });
    assert.equal(proposal.data.bomChange.price.difference, 1748);
    assert.deepEqual(await drv03(stack), before, 'nothing changed yet');

    // The workspace shows the proposal; the user clicks Confirm.
    const shown = await stack.get(`/api/proposals/${proposal.data.proposalId}`, stack.tokens.sales);
    assert.deepEqual(shown.body.to, proposal.data.to);
    const confirmed = await stack.post(`/api/proposals/${proposal.data.proposalId}/confirm`, stack.tokens.sales, undefined);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.item.variantCode, 'XD500-R8-110-4');
    assert.equal(confirmed.body.model.id, 'xd500-r8');
    assert.equal((await drv03(stack)).item.variantCode, 'XD500-R8-110-4');

    // A proposal is used once.
    const again = await stack.post(`/api/proposals/${proposal.data.proposalId}/confirm`, stack.tokens.sales, undefined);
    assert.equal(again.status, 404);

    // Audited: who asked, who confirmed, and never a price.
    const actions = stack.deps.audit.entries.map((e) => [e.action, e.userId, e.outcome]);
    assert.deepEqual(actions, [
      ['resize_item', 'u-sales-de', 'ok'],
      ['proposal_confirmed', 'u-sales-de', 'ok'],
    ]);
    assert.equal(stack.deps.audit.entries[0]!.proposalId, proposal.data.proposalId);
    const audited = allKeys(stack.deps.audit.entries);
    for (const field of PRICE_FIELDS) assert.ok(!audited.has(field), `no "${field}" in the audit`);
    assert.doesNotMatch(JSON.stringify(stack.deps.audit.entries), /EUR|difference/);
  });

  it("nobody else can confirm a user's proposal, and the user can decline it", async () => {
    stack = await startStack();
    const { data } = await call(await open(stack.tokens.sales), 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });
    const confirmByOther = await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.admin, undefined);
    assert.equal(confirmByOther.status, 404);
    assert.equal((await drv03(stack)).item.variantCode, 'XD500-R7-090-4');

    assert.equal((await stack.delete(`/api/proposals/${data.proposalId}`, stack.tokens.sales)).status, 204);
    const confirmAfter = await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, undefined);
    assert.equal(confirmAfter.status, 404);
    assert.equal((await drv03(stack)).item.variantCode, 'XD500-R7-090-4');
  });

  it('a proposal for an item that changed since is refused, not applied on top', async () => {
    stack = await startStack();
    const { data } = await call(await open(stack.tokens.sales), 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });
    // Meanwhile someone re-sizes the same drive in the workspace.
    assert.equal((await stack.post(`${PROJECT}/items/DRV-03/resize`, stack.tokens.admin, { loadPercent: 150 })).status, 200);
    const confirmed = await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, undefined);
    assert.equal(confirmed.status, 409);
    assert.equal((await drv03(stack)).item.sizingInput.loadPercent, 150);
  });

  it('a proposal expires', async () => {
    stack = await startStack({
      config: (c) => {
        c.proposalTtlMs = 50;
      },
    });
    const { data } = await call(await open(stack.tokens.sales), 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: 130 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal((await stack.post(`/api/proposals/${data.proposalId}/confirm`, stack.tokens.sales, undefined)).status, 404);
  });

  it("a channel partner's proposal carries no price", async () => {
    stack = await startStack();
    const { data, text } = await call(await open(stack.tokens.partner), 'resize_item', {
      projectId: 'P-24117',
      itemId: 'DRV-03',
      loadPercent: 130,
    });
    assert.equal(data.status, 'awaiting_confirmation');
    for (const field of PRICE_FIELDS) assert.ok(!allKeys(JSON.parse(text)).has(field), `no "${field}"`);
    assert.equal(stack.pricing.calls, 0);
  });

  it('refuses bad arguments and unknown items, without proposing anything', async () => {
    stack = await startStack();
    const client = await open(stack.tokens.sales);
    const negative = await call(client, 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03', loadPercent: -5 });
    assert.equal(negative.isError, true);
    const nothingToChange = await call(client, 'resize_item', { projectId: 'P-24117', itemId: 'DRV-03' });
    assert.equal(nothingToChange.isError, true);
    const cabinet = await call(client, 'resize_item', { projectId: 'P-24117', itemId: 'CAB-01', loadPercent: 120 });
    assert.equal(cabinet.isError, true);
    assert.match(cabinet.text, /only drives are sized/);
    const unknown = await call(client, 'get_item_details', { projectId: 'P-24117', itemId: 'DRV-99' });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /No item DRV-99/);
  });

  it('needs a valid token, like every other route', async () => {
    stack = await startStack();
    const res = await fetch(`${await stack.url()}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  });
});
