// Pricing and lead times on the ERP. Called with a service account, so it must
// only ever be reached after an entitlement check (see auth/entitlements.ts).
// Quotes are shared by everyone with the same price list.
import { canSeePrices, priceCountry } from '../auth/entitlements.ts';
import type { CachedSource, Outcome } from '../lib/cache.ts';
import { number, object, string } from '../lib/check.ts';
import { requireEnv } from '../lib/env.ts';
import { SystemError } from '../lib/errors.ts';
import { requestJson } from '../lib/http.ts';
import type { Priority, RateLimiter } from '../lib/rate-limiter.ts';
import { retry } from '../lib/retry.ts';
import { DAY, MINUTE, SECOND } from '../lib/time.ts';
import { type AdapterState, defineAdapter, type SystemSettings } from '../registry.ts';
import { fromOutcome } from '../sidebar.ts';

export interface PricingSettings extends SystemSettings {
  perSecond: number;
  apiKey: string;
}

export const pricingSystem = defineAdapter({
  id: 'pricing',
  settings: (env): PricingSettings => ({
    url: requireEnv(env, 'PRICING_URL'),
    timeoutMs: 2 * SECOND,
    retry: { attempts: 3, baseDelayMs: 100, maxDelayMs: 1 * SECOND },
    // Prices change, so a short fresh period; a quote stays usable as a
    // fallback until its own validity (24 h) ends, never after.
    cache: { freshMs: 15 * MINUTE, maxStaleMs: 1 * DAY },
    perSecond: 5, // the ERP's limit
    apiKey: requireEnv(env, 'PRICING_API_KEY'),
  }),
  create: (settings, shared) => new PricingAdapter(settings, shared),
  section: {
    appliesTo: () => true,
    load: async (pricing, { project, item, user, deadline }) => {
      // Checked before the cache or the ERP is touched, not just hidden in the UI.
      if (!canSeePrices(user)) {
        return { section: { status: 'not_permitted', message: 'Prices and lead times are not available for your role.' } };
      }
      const priceList = { country: priceCountry(user), customerGroup: project.customerGroup };
      return fromOutcome(await pricing.quote(item.variantCode, priceList, deadline, 'interactive'), (quote) => ({
        currency: quote.currency,
        unitPrice: quote.unitPrice,
        leadTimeDays: quote.leadTimeDays,
        validUntil: quote.validUntil,
        priceList,
      }));
    },
  },
});
export default pricingSystem;

export interface Quote {
  variantCode: string;
  country: string;
  customerGroup: string;
  currency: string;
  unitPrice: number;
  leadTimeDays: number;
  validUntil: string; // ISO time; the quote can't be used after it
}

export class PricingAdapter {
  readonly #settings: PricingSettings;
  readonly #quotes: CachedSource<Quote>;
  readonly #limiter: RateLimiter;

  constructor(settings: PricingSettings, shared: AdapterState) {
    this.#settings = settings;
    this.#quotes = shared.cache('quotes', settings.cache, (quote) => Date.parse(quote.validUntil));
    this.#limiter = shared.rateLimiter(settings.perSecond);
  }

  quote(
    variantCode: string,
    priceList: { country: string; customerGroup: string },
    deadline: number,
    priority: Priority,
  ): Promise<Outcome<Quote>> {
    const key = `${variantCode}|${priceList.country}|${priceList.customerGroup}`;
    return this.#quotes.get(key, () => this.#fetch(variantCode, priceList, priority, deadline), deadline);
  }

  // As for sizing: waiting for a slot and retrying stop at the caller's deadline.
  async #fetch(
    variantCode: string,
    priceList: { country: string; customerGroup: string },
    priority: Priority,
    deadline: number,
  ) {
    const { url, timeoutMs, retry: policy, apiKey } = this.#settings;
    const query = new URLSearchParams({ variant: variantCode, ...priceList });
    const body = await retry(
      async () => {
        await this.#limiter.acquire(priority, deadline);
        try {
          return await requestJson(`${url}/v1/prices?${query}`, { headers: { 'x-api-key': apiKey }, timeoutMs });
        } catch (err) {
          if (err instanceof SystemError && err.reason === 'rate_limited') this.#limiter.pause(err.retryAfterMs ?? 1000);
          throw err;
        }
      },
      policy,
      deadline,
    );
    return parseQuote(body);
  }
}

function parseQuote(body: unknown): Quote {
  const q = object(body, 'quote');
  const validUntil = string(q, 'validUntil');
  if (Number.isNaN(Date.parse(validUntil))) throw new SystemError('bad_response', 'unexpected answer: bad validUntil');
  return {
    variantCode: string(q, 'variantCode'),
    country: string(q, 'country'),
    customerGroup: string(q, 'customerGroup'),
    currency: string(q, 'currency'),
    unitPrice: number(q, 'unitPrice'),
    leadTimeDays: number(q, 'leadTimeDays'),
    validUntil,
  };
}
