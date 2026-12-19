// The document library: datasheets, certificates and wiring diagrams for a
// variant. The library decides per document who may see it, so it's called
// with the user's own token, and its lists are cached per user, never shared.
// Its links are short-lived signed URLs, so a list is never kept past the
// moment its links expire.
//
// The fourth system, added as this one file: no other adapter, route or core
// module refers to it. Only the demo starter (src/main.ts) knows about it, to
// start its mock and set DOCUMENTS_URL.
import type { TokenSource } from '../auth/token-exchange.ts';
import type { User } from '../auth/user.ts';
import type { CachedSource, Outcome } from '../lib/cache.ts';
import { array, number, object, string } from '../lib/check.ts';
import { requireEnv } from '../lib/env.ts';
import { SystemError } from '../lib/errors.ts';
import { requestJson } from '../lib/http.ts';
import { retry } from '../lib/retry.ts';
import { MINUTE, SECOND } from '../lib/time.ts';
import { type AdapterState, defineAdapter, type SystemSettings } from '../registry.ts';
import { fromOutcome } from '../sidebar.ts';

export const documentsSystem = defineAdapter({
  id: 'documents',
  settings: (env): DocumentsSettings => ({
    url: requireEnv(env, 'DOCUMENTS_URL'),
    audience: env.DOCUMENTS_AUDIENCE ?? 'documents-api',
    timeoutMs: 2 * SECOND,
    retry: { attempts: 2, baseDelayMs: 50, maxDelayMs: 200 },
    // Per user and short, with no stale fallback: an old list could show a
    // document the user has lost access to since.
    cache: { freshMs: 5 * MINUTE, maxStaleMs: 5 * MINUTE },
  }),
  create: (settings, shared) => new DocumentsAdapter(settings, shared),
  section: {
    appliesTo: () => true,
    load: async (documents, { item, user, tokens, deadline }) =>
      fromOutcome(await documents.list(item.variantCode, user, tokens, deadline), (list) => ({ documents: list })),
  },
});
export default documentsSystem;

export interface DocumentsSettings extends SystemSettings {
  audience: string; // of the tokens it accepts: the service exchanges the user's token for one
}

export interface LibraryDocument {
  id: string;
  title: string;
  kind: string; // datasheet, certificate, wiring_diagram, manual
  language: string;
  sizeKb: number;
  url: string; // signed, works without a token until urlExpiresAt
  urlExpiresAt: string;
}

// Kept back from a link's expiry, so the user has time to click it.
const LINK_MARGIN_MS = 1 * MINUTE;

export class DocumentsAdapter {
  readonly #settings: DocumentsSettings;
  readonly #lists: CachedSource<LibraryDocument[]>;

  constructor(settings: DocumentsSettings, shared: AdapterState) {
    this.#settings = settings;
    this.#lists = shared.cache('lists', settings.cache, (list) =>
      Math.min(...list.map((doc) => Date.parse(doc.urlExpiresAt) - LINK_MARGIN_MS)),
    );
  }

  list(variantCode: string, user: User, tokens: TokenSource, deadline: number): Promise<Outcome<LibraryDocument[]>> {
    return this.#lists.get(`${user.id}|${variantCode}`, () => this.#fetch(variantCode, tokens, deadline), deadline);
  }

  async #fetch(variantCode: string, tokens: TokenSource, deadline: number): Promise<LibraryDocument[]> {
    const { url, audience, timeoutMs, retry: policy } = this.#settings;
    const token = await tokens(audience, deadline);
    const query = new URLSearchParams({ variant: variantCode });
    const body = await retry(
      () => requestJson(`${url}/v1/documents?${query}`, { headers: { authorization: `Bearer ${token}` }, timeoutMs }),
      policy,
      deadline,
    );
    return array(object(body, 'document list'), 'documents').map((entry) => {
      const d = object(entry, 'document');
      const urlExpiresAt = string(d, 'urlExpiresAt');
      if (Number.isNaN(Date.parse(urlExpiresAt))) throw new SystemError('bad_response', 'unexpected answer: bad urlExpiresAt');
      return {
        id: string(d, 'id'),
        title: string(d, 'title'),
        kind: string(d, 'kind'),
        language: string(d, 'language'),
        sizeKb: number(d, 'sizeKb'),
        url: string(d, 'url'),
        urlExpiresAt,
      };
    });
  }
}
