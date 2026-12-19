import { SystemError } from './errors.ts';

export interface RequestOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
}

// One HTTP attempt that returns parsed JSON, or throws a SystemError saying why not.
export async function requestJson(url: string, options: RequestOptions): Promise<unknown> {
  const { method = 'GET', headers = {}, body, timeoutMs } = options;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new SystemError('upstream_error', timedOut ? `no answer within ${timeoutMs} ms` : 'could not connect', {
      cause: err,
    });
  }

  if (res.ok) {
    try {
      return await res.json();
    } catch (err) {
      throw new SystemError('bad_response', 'the answer is not JSON', { status: res.status, cause: err });
    }
  }

  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
  const detail = await res.json().catch(() => undefined);
  const status = res.status;
  if (status === 429) throw new SystemError('rate_limited', 'too many requests (429)', { status, retryAfterMs });
  if (status === 404) throw new SystemError('not_found', 'not found (404)', { status, detail });
  if (status === 401 || status === 403) throw new SystemError('unauthorized', `not allowed (${status})`, { status, detail });
  if (status >= 500) throw new SystemError('upstream_error', `server error (${status})`, { status, retryAfterMs });
  throw new SystemError('rejected', `request refused (${status})`, { status, detail });
}

// Retry-After is either seconds or an HTTP date.
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}
