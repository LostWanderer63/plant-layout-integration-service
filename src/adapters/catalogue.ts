// The product catalogue: variant details and their 3D models.
import type { CachedSource, Outcome } from '../lib/cache.ts';
import { array, number, object, optionalNumber, optionalString, string } from '../lib/check.ts';
import { requireEnv } from '../lib/env.ts';
import { SystemError } from '../lib/errors.ts';
import { requestJson } from '../lib/http.ts';
import { retry } from '../lib/retry.ts';
import { DAY, HOUR, SECOND } from '../lib/time.ts';
import { type AdapterState, defineAdapter, type SystemSettings } from '../registry.ts';
import { fromOutcome } from '../sidebar.ts';

export const catalogueSystem = defineAdapter({
  id: 'catalogue',
  settings: (env): SystemSettings => ({
    url: requireEnv(env, 'CATALOGUE_URL'),
    timeoutMs: 2 * SECOND,
    retry: { attempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
    // Changes rarely: in production this is our own read model, synced nightly plus a change feed.
    cache: { freshMs: 1 * HOUR, maxStaleMs: 7 * DAY },
  }),
  create: (settings, shared) => new CatalogueAdapter(settings, shared),
  section: {
    appliesTo: () => true,
    load: async (catalogue, { item, deadline }) =>
      fromOutcome(await catalogue.variant(item.variantCode, deadline), (variant) => variant),
  },
});
export default catalogueSystem;

export type ItemType = 'drive' | 'cabinet' | 'panel';

export interface ModelLod {
  level: number; // 0 = most detail
  url: string;
  sizeMb: number;
}

export interface Variant {
  code: string;
  type: ItemType;
  productName: string;
  frame?: string;
  ratedPowerKw?: number;
  voltage?: number;
  ipRating: string;
  dimensionsMm: { w: number; d: number; h: number };
  options: string[];
  model: { id: string; lods: ModelLod[] };
}

export class CatalogueAdapter {
  readonly #settings: SystemSettings;
  readonly #variants: CachedSource<Variant>;

  constructor(settings: SystemSettings, shared: AdapterState) {
    this.#settings = settings;
    this.#variants = shared.cache('variants', settings.cache);
  }

  variant(code: string, deadline: number): Promise<Outcome<Variant>> {
    return this.#variants.get(code, () => this.#fetchVariant(code, deadline), deadline);
  }

  // Retries stop at the caller's deadline; an attempt already running finishes
  // and fills the cache.
  async #fetchVariant(code: string, deadline: number): Promise<Variant> {
    const { url, timeoutMs, retry: policy } = this.#settings;
    const body = await retry(
      () => requestJson(`${url}/v1/variants/${encodeURIComponent(code)}`, { timeoutMs }),
      policy,
      deadline,
    );
    return parseVariant(body);
  }
}

function parseVariant(body: unknown): Variant {
  const v = object(body, 'variant');
  const type = string(v, 'type');
  if (type !== 'drive' && type !== 'cabinet' && type !== 'panel') {
    throw new SystemError('bad_response', `unexpected answer: unknown type "${type}"`);
  }
  const dims = object(v.dimensionsMm, 'dimensionsMm');
  const model = object(v.model, 'model');
  return {
    code: string(v, 'code'),
    type,
    productName: string(v, 'productName'),
    frame: optionalString(v, 'frame'),
    ratedPowerKw: optionalNumber(v, 'ratedPowerKw'),
    voltage: optionalNumber(v, 'voltage'),
    ipRating: string(v, 'ipRating'),
    dimensionsMm: { w: number(dims, 'w'), d: number(dims, 'd'), h: number(dims, 'h') },
    options: array(v, 'options').filter((o): o is string => typeof o === 'string'),
    model: {
      id: string(model, 'id'),
      lods: array(model, 'lods').map((lod) => {
        const l = object(lod, 'lod');
        return { level: number(l, 'level'), url: string(l, 'url'), sizeMb: number(l, 'sizeMb') };
      }),
    },
  };
}
