// Tokens for systems that act as the user (sizing, documents), by OAuth 2.0
// Token Exchange (RFC 8693). The workspace token's audience is this service,
// so it's never passed on. For each such system, the service gives the
// identity provider the user's token and gets one back for that system: the
// same user and claims, the system's audience, at most 5 minutes, and the
// service named as the actor (`act`), so the system can tell a delegated call
// from the user's own.
//
// Exchanged tokens stay in this process's memory, never in shared state, and
// never outlive the user's own token (the provider caps them at its expiry).
import { createHash } from 'node:crypto';
import { beforeDeadline } from '../lib/cache.ts';
import { SystemError } from '../lib/errors.ts';

// A token for `audience` on the user's behalf. Throws a SystemError.
export type TokenSource = (audience: string, deadline: number) => Promise<string>;

export interface TokenExchangeOptions {
  tokenEndpoint: string; // from the issuer's discovery document
  clientId: string;      // this service's client at the identity provider
  clientSecret: string;
  timeoutMs?: number;
}

const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';
const EXPIRY_MARGIN_MS = 30_000; // a cached token is replaced this long before it expires
const MAX_CACHED = 10_000;

interface Exchanged {
  token: string;
  expiresAt: number;
}

export class TokenExchanger {
  readonly #options: TokenExchangeOptions;
  readonly #basic: string;
  readonly #cache = new Map<string, Exchanged>();
  readonly #inflight = new Map<string, Promise<Exchanged>>();

  constructor(options: TokenExchangeOptions) {
    this.#options = options;
    // client_secret_basic: id and secret are form-encoded before base64 (RFC 6749, 2.3.1).
    this.#basic = Buffer.from(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`).toString('base64');
  }

  // The tokens one request may use, for the user whose token it carries.
  for(subjectToken: string): TokenSource {
    return (audience, deadline) => this.exchange(subjectToken, audience, deadline);
  }

  async exchange(subjectToken: string, audience: string, deadline: number): Promise<string> {
    const key = `${createHash('sha256').update(subjectToken).digest('base64url')}|${audience}`;
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.token;

    let running = this.#inflight.get(key);
    if (!running) {
      running = this.#request(subjectToken, audience);
      this.#inflight.set(key, running);
      running.then(
        (exchanged) => this.#remember(key, exchanged),
        () => {},
      ).finally(() => this.#inflight.delete(key));
    }
    return (await beforeDeadline(running, deadline)).token;
  }

  #remember(key: string, exchanged: Exchanged): void {
    this.#cache.delete(key);
    this.#cache.set(key, exchanged);
    if (this.#cache.size <= MAX_CACHED) return;
    const now = Date.now();
    for (const [k, e] of this.#cache) if (e.expiresAt <= now) this.#cache.delete(k);
    while (this.#cache.size > MAX_CACHED) this.#cache.delete(this.#cache.keys().next().value!);
  }

  async #request(subjectToken: string, audience: string): Promise<Exchanged> {
    const timeoutMs = this.#options.timeoutMs ?? 2000;
    let res: Response;
    try {
      res = await fetch(this.#options.tokenEndpoint, {
        method: 'POST',
        headers: {
          authorization: `Basic ${this.#basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: GRANT_TYPE,
          subject_token: subjectToken,
          subject_token_type: ACCESS_TOKEN,
          requested_token_type: ACCESS_TOKEN,
          audience,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timedOut = err instanceof Error && err.name === 'TimeoutError';
      throw new SystemError('upstream_error', `the identity provider ${timedOut ? `didn't answer within ${timeoutMs} ms` : "couldn't be reached"}`, { cause: err });
    }
    const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (res.status >= 500) throw new SystemError('upstream_error', `the identity provider failed (${res.status})`, { status: res.status });
    if (!res.ok) {
      // invalid_grant (the user's token), invalid_target (the audience), invalid_client (ours)
      const code = typeof body?.error === 'string' ? body.error : String(res.status);
      throw new SystemError('unauthorized', `no token for ${audience} on the user's behalf (${code})`, { status: res.status });
    }
    if (typeof body?.access_token !== 'string' || body.token_type?.toString().toLowerCase() !== 'bearer') {
      throw new SystemError('bad_response', 'the identity provider sent no bearer token');
    }
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 60;
    return { token: body.access_token, expiresAt: Date.now() + expiresIn * 1000 };
  }
}
