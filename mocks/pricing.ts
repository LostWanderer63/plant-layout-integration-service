// Mock pricing service on the ERP: prices by country and customer group, with
// lead times. Rate limited: more than `perSecond` requests in any second get 429.
import { type Behaviour, listen, misbehave, type Mock, mockServer, readData } from './common.ts';

interface PriceFile {
  countries: Record<string, { currency: string; rate: number; extraLeadDays: number }>;
  customerGroups: Record<string, number>;
  variants: Record<string, { listPriceEur: number; leadTimeDays: number }>;
}

export interface PricingBehaviour extends Behaviour {
  perSecond: number;
}

export interface PricingMock extends Mock<PricingBehaviour> {
  rejected: number;         // requests refused with 429
  busiestSecond(): number;  // the most requests seen in any one-second window
}

const QUOTE_VALID_MS = 24 * 60 * 60 * 1000;

export async function startPricing(options: {
  apiKey: string;
  port?: number;
  host?: string;
  behaviour?: Partial<PricingBehaviour>;
  random?: () => number;
}): Promise<PricingMock> {
  const data = readData<PriceFile>('prices.json');
  const random = options.random ?? Math.random;
  const app = mockServer();
  const seen: number[] = []; // arrival times, for the rate limit
  let busiest = 0;
  const mock: PricingMock = {
    url: '',
    behaviour: { latencyMs: [30, 120], failureRate: 0, down: false, perSecond: 5, ...options.behaviour },
    calls: 0,
    rejected: 0,
    busiestSecond: () => busiest,
    close: () => app.close(),
  };

  app.get<{ Querystring: { variant?: string; country?: string; customerGroup?: string } }>(
    '/v1/prices',
    async (req, reply) => {
      mock.calls++;
      if (req.headers['x-api-key'] !== options.apiKey) return reply.code(401).send({ error: 'bad api key' });

      const now = Date.now();
      while (seen.length > 0 && seen[0]! <= now - 1000) seen.shift();
      if (seen.length >= mock.behaviour.perSecond) {
        mock.rejected++;
        return reply.code(429).header('retry-after', '1').send({ error: 'rate limit exceeded' });
      }
      seen.push(now);
      busiest = Math.max(busiest, seen.length);

      const outcome = await misbehave(mock.behaviour, random);
      if (outcome !== 'ok') return reply.code(503).send({ error: 'unavailable' });

      const { variant = '', country = '', customerGroup = 'standard' } = req.query;
      const base = data.variants[variant];
      const market = data.countries[country];
      const discount = data.customerGroups[customerGroup];
      if (!base || !market || discount === undefined) return reply.code(404).send({ error: 'no price for that' });

      const decimals = market.currency === 'VND' ? 0 : 2;
      const unitPrice = Number((base.listPriceEur * market.rate * discount).toFixed(decimals));
      return {
        variantCode: variant,
        country,
        customerGroup,
        currency: market.currency,
        unitPrice,
        leadTimeDays: base.leadTimeDays + market.extraLeadDays,
        validUntil: new Date(now + QUOTE_VALID_MS).toISOString(),
      };
    },
  );

  mock.url = await listen(app, options.port, options.host);
  return mock;
}
