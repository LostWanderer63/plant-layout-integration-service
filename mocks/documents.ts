// Mock document library: datasheets, certificates and wiring diagrams. Like the
// real one, it decides per document who may see it, from the caller's token,
// and hands out short-lived signed links. It accepts only tokens for itself.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type Behaviour, listen, misbehave, type Mock, mockServer, readData, tokenChecker } from './common.ts';

interface DocumentRecord {
  id: string;
  title: string;
  kind: string;
  language: string;
  sizeKb: number;
  products: string[];
  frames?: string[]; // only for these frames of the product
  roles?: string[];  // only for these roles
}

const LINK_VALID_MS = 10 * 60 * 1000;

export async function startDocuments(options: {
  issuer: string; // whose tokens it accepts
  audience?: string;
  port?: number;
  host?: string;
  behaviour?: Partial<Behaviour>;
  random?: () => number;
}): Promise<Mock> {
  const checkToken = tokenChecker(options.issuer, options.audience ?? 'documents-api');
  const { documents } = readData<{ documents: DocumentRecord[] }>('documents.json');
  const variants = new Map(
    readData<{ variants: { code: string; productId: string; frame?: string }[] }>('catalogue.json').variants.map((v) => [v.code, v]),
  );
  const secret = randomBytes(32);
  const sign = (id: string, expires: number) => createHmac('sha256', secret).update(`${id}|${expires}`).digest('base64url');
  const random = options.random ?? Math.random;
  const app = mockServer();
  const mock: Mock = {
    url: '',
    behaviour: { latencyMs: [20, 80], failureRate: 0, down: false, ...options.behaviour },
    calls: 0,
    close: () => app.close(),
  };

  app.get<{ Querystring: { variant?: string } }>('/v1/documents', async (req, reply) => {
    mock.calls++;
    const caller = await checkToken(req.headers.authorization);
    const role = caller?.role;
    if (typeof role !== 'string') return reply.code(401).send({ error: 'a token for the document library is required' });
    mock.lastCaller = caller;
    const outcome = await misbehave(mock.behaviour, random);
    if (outcome !== 'ok') return reply.code(503).send({ error: 'unavailable' });

    const variant = variants.get(req.query.variant ?? '');
    if (!variant) return reply.code(404).send({ error: 'unknown variant' });
    const expires = Date.now() + LINK_VALID_MS;
    return {
      documents: documents
        .filter((d) => d.products.includes(variant.productId))
        .filter((d) => !d.frames || (variant.frame !== undefined && d.frames.includes(variant.frame)))
        .filter((d) => !d.roles || d.roles.includes(role))
        .map(({ id, title, kind, language, sizeKb }) => ({
          id,
          title,
          kind,
          language,
          sizeKb,
          url: `${mock.url}/files/${id}?expires=${expires}&signature=${sign(id, expires)}`,
          urlExpiresAt: new Date(expires).toISOString(),
        })),
    };
  });

  // The signed link itself: no token needed, but only until it expires.
  app.get<{ Params: { id: string }; Querystring: { expires?: string; signature?: string } }>('/files/:id', async (req, reply) => {
    const expires = Number(req.query.expires);
    const given = Buffer.from(req.query.signature ?? '');
    const expected = Buffer.from(sign(req.params.id, expires));
    if (!(expires > Date.now()) || given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(403).send({ error: 'the link has expired or is not valid' });
    }
    const doc = documents.find((d) => d.id === req.params.id);
    if (!doc) return reply.code(404).send({ error: 'no such document' });
    return reply.type('text/plain').send(`${doc.title}\n(placeholder for the ${doc.sizeKb} kB file)\n`);
  });

  mock.url = await listen(app, options.port, options.host);
  return mock;
}
