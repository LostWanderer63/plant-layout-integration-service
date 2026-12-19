// Mock sizing tool: motor data in, the smallest drive variant that can carry
// the load out. Slow (0.5 to 3 s) and fails 20 % of requests, by default.
import { type Behaviour, listen, misbehave, type Mock, mockServer, readData, tokenChecker } from './common.ts';

interface DriveVariant {
  code: string;
  productId: string;
  frame?: string;
  ratedPowerKw?: number;
  voltage?: number;
}

// A drive should run at no more than 95 % of its rating.
const MAX_UTILISATION = 0.95;

export async function startSizing(options: {
  issuer: string; // whose tokens it accepts
  audience?: string;
  port?: number;
  host?: string;
  behaviour?: Partial<Behaviour>;
  random?: () => number;
}): Promise<Mock> {
  const checkToken = tokenChecker(options.issuer, options.audience ?? 'sizing-api');
  const drives = readData<{ variants: DriveVariant[] }>('catalogue.json')
    .variants.filter((v) => v.productId === 'XD500')
    .sort((a, b) => a.ratedPowerKw! - b.ratedPowerKw!);
  const random = options.random ?? Math.random;
  const app = mockServer();
  let runs = 0;
  const mock: Mock = {
    url: '',
    behaviour: { latencyMs: [500, 3000], failureRate: 0.2, down: false, ...options.behaviour },
    calls: 0,
    close: () => app.close(),
  };

  app.post<{ Body: { motorPowerKw: number; voltage: number; loadPercent: number } }>(
    '/v2/sizing-runs',
    {
      schema: {
        body: {
          type: 'object',
          required: ['motorPowerKw', 'voltage', 'loadPercent'],
          properties: { motorPowerKw: { type: 'number' }, voltage: { type: 'number' }, loadPercent: { type: 'number' } },
        },
      },
    },
    async (req, reply) => {
      mock.calls++;
      // Called on a user's behalf, with a token for this tool.
      const caller = await checkToken(req.headers.authorization);
      if (!caller) return reply.code(401).send({ error: 'a token for the sizing tool is required' });
      mock.lastCaller = caller;
      const outcome = await misbehave(mock.behaviour, random);
      if (outcome === 'down') return reply.code(503).header('retry-after', '3600').send({ error: 'maintenance' });
      if (outcome === 'fail') return reply.code(503).send({ error: 'sizing engine busy' });

      const { motorPowerKw, voltage, loadPercent } = req.body;
      const requiredKw = (motorPowerKw * loadPercent) / 100;
      const drive = drives.find((d) => d.voltage === voltage && d.ratedPowerKw! * MAX_UTILISATION >= requiredKw);
      if (!drive) {
        return reply.code(422).send({
          error: 'no_variant',
          message: `No drive variant can carry ${requiredKw} kW at ${voltage} V.`,
        });
      }
      return {
        runId: `run-${++runs}`,
        recommendation: { variantCode: drive.code, frame: drive.frame, ratedPowerKw: drive.ratedPowerKw },
        utilisationPercent: Math.round((requiredKw / drive.ratedPowerKw!) * 100),
      };
    },
  );

  mock.url = await listen(app, options.port, options.host);
  return mock;
}
