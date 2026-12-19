// The adapter registry: each system is one file, found at start-up, and a new
// system joins the sidebar without any change to the others.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.ts';
import { loadAdapters } from '../src/registry.ts';
import { PROJECT, type Stack, startStack } from './helpers.ts';

const EXTRA = new URL('./fixtures/extra-adapters/', import.meta.url);

// A stand-in for the harmonics calculator's API.
async function startHarmonicsMock(): Promise<{ url: string; app: FastifyInstance; down: { value: boolean } }> {
  const app = Fastify({ logger: false, forceCloseConnections: true });
  const down = { value: false };
  app.post<{ Body: { motorPowerKw: number } }>('/v1/thd', async (req, reply) => {
    if (down.value) return reply.code(503).send({ error: 'down' });
    const thdPercent = Math.round(30 + req.body.motorPowerKw / 10);
    return { thdPercent, withinLimit: thdPercent <= 35 };
  });
  return { url: await app.listen({ port: 0, host: '127.0.0.1' }), app, down };
}

describe('adapter registry', () => {
  let stack: Stack | undefined;
  let harmonics: Awaited<ReturnType<typeof startHarmonicsMock>> | undefined;
  afterEach(async () => {
    await stack?.close();
    await harmonics?.app.close();
    stack = harmonics = undefined;
  });

  it('loads every system in src/adapters, each with its sidebar section', async () => {
    const adapters = await loadAdapters();
    assert.deepEqual(adapters.map((a) => a.id), ['catalogue', 'documents', 'pricing', 'sizing']);
    for (const adapter of adapters) assert.ok(adapter.section, `${adapter.id} feeds a section`);
  });

  it('a harmonics calculator joins the sidebar as one new file, and the other sections are unchanged', async () => {
    harmonics = await startHarmonicsMock();
    stack = await startStack({ adapterDirs: [EXTRA], env: { HARMONICS_URL: harmonics.url } });

    const drive = await stack.get(`${PROJECT}/items/DRV-03/sidebar`, stack.tokens.sales);
    const sections = drive.body.sections;
    assert.deepEqual(Object.keys(sections).sort(), ['catalogue', 'documents', 'harmonics', 'pricing', 'sizing']);
    assert.deepEqual(sections.harmonics.data, { thdPercent: 38, withinLimit: false });
    for (const id of ['catalogue', 'documents', 'pricing', 'sizing']) assert.equal(sections[id].status, 'ok');

    // It applies to drives only, as it says.
    const cabinet = await stack.get(`${PROJECT}/items/CAB-01/sidebar`, stack.tokens.sales);
    assert.equal(cabinet.body.sections.harmonics, undefined);

    // When it fails, only its own panel says so.
    harmonics.down.value = true;
    const other = await stack.get(`${PROJECT}/items/DRV-01/sidebar`, stack.tokens.sales);
    assert.equal(other.body.sections.harmonics.status, 'unavailable');
    assert.equal(other.body.sections.sizing.status, 'ok');
  });

  it('refuses a file in the adapter folder that is not an adapter, and says what to do', async () => {
    await assert.rejects(
      loadAdapters([new URL('./fixtures/not-an-adapter/', import.meta.url)]),
      /notes\.ts doesn't export an adapter: end it with "export default defineAdapter/,
    );
  });

  it('says which setting is missing', async () => {
    const adapters = await loadAdapters();
    const oidc = { OIDC_ISSUER: 'http://idp', OIDC_CLIENT_ID: 'integration-service', OIDC_CLIENT_SECRET: 'x' };
    assert.throws(() => loadConfig({ OIDC_ISSUER: 'http://idp' }, adapters), /OIDC_CLIENT_ID is not set/);
    assert.throws(() => loadConfig(oidc, adapters), /CATALOGUE_URL is not set/);
  });
});
