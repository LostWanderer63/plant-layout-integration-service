// A sixth tool joining the sidebar: a harmonics calculator. This one file is
// everything the service needs for it. The registry test loads it from this
// folder, next to src/adapters/, and nothing else changes.
import type { CachedSource } from '../../../src/lib/cache.ts';
import { number, object } from '../../../src/lib/check.ts';
import { requireEnv } from '../../../src/lib/env.ts';
import { requestJson } from '../../../src/lib/http.ts';
import { retry } from '../../../src/lib/retry.ts';
import { HOUR, SECOND } from '../../../src/lib/time.ts';
import { type AdapterState, defineAdapter, type SystemSettings } from '../../../src/registry.ts';
import { fromOutcome } from '../../../src/sidebar.ts';

interface Harmonics {
  thdPercent: number; // total harmonic distortion of the drive's input current
  withinLimit: boolean;
}

class HarmonicsAdapter {
  readonly #settings: SystemSettings;
  readonly #results: CachedSource<Harmonics>;

  constructor(settings: SystemSettings, shared: AdapterState) {
    this.#settings = settings;
    this.#results = shared.cache('results', settings.cache);
  }

  distortion(motorPowerKw: number, voltage: number, deadline: number) {
    const { url, timeoutMs, retry: policy } = this.#settings;
    return this.#results.get(
      `${motorPowerKw}|${voltage}`,
      async () => {
        const body = object(
          await retry(() => requestJson(`${url}/v1/thd`, { method: 'POST', body: { motorPowerKw, voltage }, timeoutMs }), policy, deadline),
          'harmonics',
        );
        return { thdPercent: number(body, 'thdPercent'), withinLimit: body.withinLimit === true };
      },
      deadline,
    );
  }
}

export default defineAdapter({
  id: 'harmonics',
  settings: (env): SystemSettings => ({
    url: requireEnv(env, 'HARMONICS_URL'),
    timeoutMs: 2 * SECOND,
    retry: { attempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
    cache: { freshMs: 1 * HOUR, maxStaleMs: 24 * HOUR },
  }),
  create: (settings, shared) => new HarmonicsAdapter(settings, shared),
  section: {
    appliesTo: (item) => item.type === 'drive' && item.sizingInput !== undefined,
    load: async (harmonics, { item, deadline }) =>
      fromOutcome(await harmonics.distortion(item.sizingInput!.motorPowerKw, item.sizingInput!.voltage, deadline), (h) => h),
  },
});
