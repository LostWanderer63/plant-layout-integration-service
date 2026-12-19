// The sizing tool: motor data in, recommended drive variant out. Slow and
// unreliable, so it gets every guard: a shared cache per input, one call per
// input at a time, a rate limit, retries and a circuit breaker.
import type { TokenSource } from '../auth/token-exchange.ts';
import type { CachedSource, Outcome } from '../lib/cache.ts';
import { number, object, string } from '../lib/check.ts';
import type { CircuitBreaker } from '../lib/circuit-breaker.ts';
import { requireEnv } from '../lib/env.ts';
import { requestJson } from '../lib/http.ts';
import type { Priority, RateLimiter } from '../lib/rate-limiter.ts';
import { retry } from '../lib/retry.ts';
import { DAY, SECOND } from '../lib/time.ts';
import { type AdapterState, defineAdapter, type SystemSettings } from '../registry.ts';
import { fromOutcome } from '../sidebar.ts';

export interface SizingSettings extends SystemSettings {
  audience: string; // of the tokens it accepts: the service exchanges the user's token for one
  perSecond: number;
  breaker: { failureThreshold: number; openMs: number };
}

export const sizingSystem = defineAdapter({
  id: 'sizing',
  settings: (env): SizingSettings => ({
    url: requireEnv(env, 'SIZING_URL'),
    audience: env.SIZING_AUDIENCE ?? 'sizing-api',
    timeoutMs: 5 * SECOND, // a run takes 0.5 to 3 s here, 1 to 6 s in the real tool
    retry: { attempts: 2, baseDelayMs: 200, maxDelayMs: 1 * SECOND },
    // A result depends only on its inputs, so it's shared by all users.
    cache: { freshMs: 1 * DAY, maxStaleMs: 7 * DAY },
    perSecond: 20, // the sizing tool's limit for our whole service
    breaker: { failureThreshold: 5, openMs: 15 * SECOND },
  }),
  create: (settings, shared) => new SizingAdapter(settings, shared),
  section: {
    appliesTo: (item) => item.type === 'drive' && item.sizingInput !== undefined,
    load: async (sizing, { item, tokens, deadline }) =>
      fromOutcome(await sizing.size(item.sizingInput!, tokens, deadline, 'interactive'), (result) => ({
        input: result.input,
        variantCode: result.variantCode,
        frame: result.frame,
        ratedPowerKw: result.ratedPowerKw,
        utilisationPercent: result.utilisationPercent,
        runId: result.runId,
        // false when the layout holds a different variant than sizing recommends
        matchesLayout: result.variantCode === item.variantCode,
      })),
  },
  health: async (sizing) => ({ circuit: await sizing.breaker.state() }),
});
export default sizingSystem;

export interface SizingInput {
  motorPowerKw: number;
  voltage: number;
  loadPercent: number; // how hard the motor is driven, 100 = its rated power
}

export interface SizingResult {
  runId: string;
  variantCode: string;
  frame: string;
  ratedPowerKw: number;
  utilisationPercent: number;
  input: SizingInput;
}

export class SizingAdapter {
  readonly #settings: SizingSettings;
  readonly #results: CachedSource<SizingResult>;
  readonly #limiter: RateLimiter;
  readonly breaker: CircuitBreaker;

  constructor(settings: SizingSettings, shared: AdapterState) {
    this.#settings = settings;
    this.#results = shared.cache('results', settings.cache);
    this.#limiter = shared.rateLimiter(settings.perSecond);
    this.breaker = shared.breaker(settings.breaker);
  }

  // The sizing tool is called on the user's behalf, with a token for it that
  // `tokens` gets in exchange for the user's (only when there's no cached result).
  size(input: SizingInput, tokens: TokenSource, deadline: number, priority: Priority): Promise<Outcome<SizingResult>> {
    return this.#results.get(inputKey(input), () => this.#run(input, tokens, priority, deadline), deadline);
  }

  // Waiting for a slot and retrying both stop at the caller's deadline: nobody
  // queues work that nobody waits for. A run already started finishes anyway
  // and fills the cache for the next request.
  async #run(input: SizingInput, tokens: TokenSource, priority: Priority, deadline: number): Promise<SizingResult> {
    const { url, audience, timeoutMs, retry: policy } = this.#settings;
    const token = await tokens(audience, deadline);
    const body = await retry(
      async () => {
        await this.#limiter.acquire(priority, deadline);
        return this.breaker.run(() =>
          requestJson(`${url}/v2/sizing-runs`, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            body: input,
            timeoutMs,
          }),
        );
      },
      policy,
      deadline,
    );
    return parseResult(body, input);
  }
}

export function inputKey(input: SizingInput): string {
  return `${input.motorPowerKw}|${input.voltage}|${input.loadPercent}`;
}

function parseResult(body: unknown, input: SizingInput): SizingResult {
  const r = object(body, 'sizing run');
  const rec = object(r.recommendation, 'recommendation');
  return {
    runId: string(r, 'runId'),
    variantCode: string(rec, 'variantCode'),
    frame: string(rec, 'frame'),
    ratedPowerKw: number(rec, 'ratedPowerKw'),
    utilisationPercent: number(r, 'utilisationPercent'),
    input,
  };
}
