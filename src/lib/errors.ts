// Why a call to an enterprise system didn't give us data. Sections report the
// reason to the frontend, retries and the circuit breaker decide from it.
export type FailureReason =
  | 'timeout'        // the caller's time budget ran out (the call may still finish later)
  | 'circuit_open'   // the circuit breaker is refusing calls for now
  | 'rate_limited'   // no free slot under the system's rate limit in time, or it answered 429
  | 'upstream_error' // network error, attempt timeout or 5xx
  | 'bad_response'   // the system answered with something we can't read
  | 'not_found'      // 404
  | 'unauthorized'   // 401 or 403, or no token could be got for the system on the user's behalf
  | 'rejected';      // any other 4xx: the request itself is wrong, retrying won't help

export class SystemError extends Error {
  readonly reason: FailureReason;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  readonly detail: unknown;

  constructor(
    reason: FailureReason,
    message: string,
    options: { status?: number; retryAfterMs?: number; detail?: unknown; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'SystemError';
    this.reason = reason;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
    this.detail = options.detail;
  }
}

export function asSystemError(err: unknown): SystemError {
  if (err instanceof SystemError) return err;
  return new SystemError('upstream_error', err instanceof Error ? err.message : String(err), { cause: err });
}

// Worth another try: the system may answer next time. A 429 from the system is
// retried after its Retry-After; our own limiter saying "no slot in time" is not,
// since that is already the answer for this deadline.
export function isRetryable(err: unknown): boolean {
  if (!(err instanceof SystemError)) return false;
  return err.reason === 'upstream_error' || (err.reason === 'rate_limited' && err.status === 429);
}

// Counts against the circuit breaker: the system itself is failing. A 4xx or a
// 429 means the system is up and answering, so it doesn't count.
export function isSystemFailure(err: unknown): boolean {
  return !(err instanceof SystemError) || err.reason === 'upstream_error' || err.reason === 'bad_response';
}
