// Starts the mock systems, a mock identity provider and the service, then
// prints tokens and example requests. In production the same variables
// (OIDC_ISSUER, CATALOGUE_URL, ...) point at the real systems.
//
// Shared state is in memory unless REDIS_URL is set; then it's in Redis, with
// a memory backup for when Redis can't be reached. (Two replicas sharing
// Redis are shown in test/shared-state.test.ts: this demo starts its own mocks,
// identity provider included, so two copies of it wouldn't share users.)
import { randomBytes } from 'node:crypto';
import { startCatalogue } from '../mocks/catalogue.ts';
import { startDocuments } from '../mocks/documents.ts';
import { startIssuer } from '../mocks/issuer.ts';
import { startPricing } from '../mocks/pricing.ts';
import { startSizing } from '../mocks/sizing.ts';
import { buildApp } from './app.ts';
import { AuditLog } from './assistant/audit.ts';
import { loadConfig } from './config.ts';
import { createDeps } from './deps.ts';
import { loadAdapters } from './registry.ts';
import { createSharedState } from './state/index.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const mockPort = (offset: number) => Number(process.env.MOCK_BASE_PORT ?? 4100) + offset;
const secret = () => randomBytes(16).toString('hex'); // new on every start

const pricingApiKey = secret(); // service account for the ERP
const client = { id: 'integration-service', secret: secret(), audiences: ['sizing-api', 'documents-api'] };
const hostWebhookSecret = process.env.HOST_WEBHOOK_SECRET || secret();

const issuer = await startIssuer({ port: mockPort(0), host, clients: [client] });
const catalogue = await startCatalogue({ port: mockPort(1), host });
const sizing = await startSizing({ port: mockPort(2), host, issuer: issuer.url });
const pricing = await startPricing({ port: mockPort(3), host, apiKey: pricingApiKey });
const documents = await startDocuments({ port: mockPort(4), host, issuer: issuer.url });

const env = {
  OIDC_ISSUER: issuer.url,
  OIDC_CLIENT_ID: client.id,
  OIDC_CLIENT_SECRET: client.secret,
  CATALOGUE_URL: catalogue.url,
  SIZING_URL: sizing.url,
  PRICING_URL: pricing.url,
  PRICING_API_KEY: pricingApiKey,
  DOCUMENTS_URL: documents.url,
  HOST_WEBHOOK_SECRET: hostWebhookSecret,
};
const adapters = await loadAdapters();
// Audit entries go to their own stream (stderr here), apart from the request log.
const audit = new AuditLog((entry) => process.stderr.write(`${JSON.stringify({ audit: entry })}\n`));
const state = await createSharedState({
  redisUrl: process.env.REDIS_URL,
  replicas: process.env.REPLICAS ? Number(process.env.REPLICAS) : undefined,
  onError: (message) => process.stderr.write(`${JSON.stringify({ level: 'warn', msg: message })}\n`),
});
const deps = await createDeps(loadConfig(env, adapters), adapters, { audit, state });
const app = buildApp(deps, { logger: process.env.LOG !== '0' });
const url = await app.listen({ port, host });

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await state.close();
    await Promise.all([issuer, catalogue, sizing, pricing, documents].map((mock) => mock.close()));
    process.exit(0);
  });
}

const tokens = {
  sales: await issuer.issue({ sub: 'u-1001', name: 'Sales engineer (DE)', role: 'sales_engineer', country: 'DE' }),
  partner: await issuer.issue({ sub: 'u-2001', name: 'Channel partner (DE)', role: 'channel_partner', country: 'DE' }),
  admin: await issuer.issue({ sub: 'u-3001', name: 'Administrator (US)', role: 'administrator', country: 'US' }),
};

// A deployed demo sets PRINT_SECRETS=0: its logs go to a log service, and
// tokens and secrets don't belong there. Tokens come from /dev/token instead.
const secretsBlock =
  process.env.PRINT_SECRETS === '0'
    ? `Tokens from ${issuer.url}/dev/token?role=sales_engineer (or channel_partner, administrator; &country=GB)`
    : `Tokens, valid 8 hours (more from ${issuer.url}/dev/token?role=channel_partner&country=GB):
  export SALES=${tokens.sales}
  export PARTNER=${tokens.partner}
  export ADMIN=${tokens.admin}
  export HOST_WEBHOOK_SECRET=${hostWebhookSecret} SERVICE_URL=${url}`;

console.log(`
Integration service on ${url}
  systems: ${adapters.map((a) => a.id).join(', ')}
  shared state: ${
    state.kind === 'memory'
      ? 'in memory (set REDIS_URL to share it between replicas)'
      : state.connected()
        ? 'Redis, with a memory backup'
        : "memory backup for now: Redis isn't reachable yet, and is tried in the background"
  }

Mock systems:
  identity provider  ${issuer.url}   (also exchanges tokens for sizing-api and documents-api)
  catalogue          ${catalogue.url}
  sizing tool        ${sizing.url}   (0.5 to 3 s, fails 20 % of requests)
  pricing (ERP)      ${pricing.url}   (5 requests a second)
  document library   ${documents.url}

${secretsBlock}

Try:
  curl -s -H "Authorization: Bearer $SALES"   ${url}/api/projects/P-24117/items/DRV-03/sidebar
  curl -s -H "Authorization: Bearer $PARTNER" ${url}/api/projects/P-24117/bom
  curl -s -X POST -H "Authorization: Bearer $SALES" -H 'content-type: application/json' \\
       -d '{"loadPercent": 130}' ${url}/api/projects/P-24117/items/DRV-03/resize

The live channel (WebSocket) at ${url.replace(/^http/, 'ws')}/live. To watch it, in another terminal:
  npm run live -- P-24117 DRV-02          selects DRV-02 (late sections arrive), then shows changes to P-24117
  npm run host-notice -- P-24117 DRV-01   sends a signed change notice, as the host would

The assistant's tools: MCP (streamable HTTP) at ${url}/api/mcp, with the same bearer token.
`);
