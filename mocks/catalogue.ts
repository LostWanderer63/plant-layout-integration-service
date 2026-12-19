// Mock product catalogue, backed by the static file data/catalogue.json.
import { type Behaviour, listen, misbehave, type Mock, mockServer, readData } from './common.ts';

interface CatalogueFile {
  products: { id: string; name: string; type: string }[];
  models: { id: string; name: string; lods: unknown[] }[];
  variants: ({ code: string; productId: string; modelId: string } & Record<string, unknown>)[];
}

export async function startCatalogue(
  options: { port?: number; host?: string; behaviour?: Partial<Behaviour>; random?: () => number } = {},
): Promise<Mock> {
  const data = readData<CatalogueFile>('catalogue.json');
  const products = new Map(data.products.map((p) => [p.id, p]));
  const models = new Map(data.models.map((m) => [m.id, m]));
  const variants = new Map(data.variants.map((v) => [v.code, v]));
  const random = options.random ?? Math.random;
  const app = mockServer();
  const mock: Mock = {
    url: '',
    behaviour: { latencyMs: [10, 40], failureRate: 0, down: false, ...options.behaviour },
    calls: 0,
    close: () => app.close(),
  };

  app.get<{ Params: { code: string } }>('/v1/variants/:code', async (req, reply) => {
    mock.calls++;
    const outcome = await misbehave(mock.behaviour, random);
    if (outcome !== 'ok') return reply.code(503).send({ error: 'unavailable' });
    const variant = variants.get(req.params.code);
    if (!variant) return reply.code(404).send({ error: 'unknown variant' });
    const { productId, modelId, ...rest } = variant;
    const product = products.get(productId)!;
    return { ...rest, type: product.type, productName: product.name, model: models.get(modelId) };
  });

  mock.url = await listen(app, options.port, options.host);
  return mock;
}
