/**
 * Errors for failed API requests on the client, and the React Query retry
 * rule built on them.
 *
 * A query function that throws a plain `Error` for a non-OK response hides the
 * status, and React Query then retries it three times with backoff. That is
 * right for a network failure or a 5xx, and wrong for a 4xx: a project that
 * was deleted (404), access that was revoked (403) or a session that ended
 * (401) answers the same on every retry. Query functions throw `HttpError`
 * so `shouldRetryQuery` (the app-wide default, see `query-client.ts`) can tell.
 */

/** A response with a non-OK status. `message` is the server's `error` text when it sent one. */
export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpError'
    this.status = status
  }
}

/**
 * Build the error for a non-OK response: the body's `error` string when the
 * server sent one, `fallback` otherwise (also when the body is not JSON).
 */
export async function httpErrorFromResponse(res: Response, fallback: string): Promise<HttpError> {
  const body = await res.json().catch(() => null)
  const message = typeof body?.error === 'string' && body.error !== '' ? body.error : fallback
  return new HttpError(res.status, message)
}

/** True for an error that carries a 4xx status: asking again gets the same answer. */
export function isClientHttpError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('status' in error)) return false
  const status = error.status
  return typeof status === 'number' && status >= 400 && status < 500
}

/**
 * Whether sending the same request again could succeed.
 *
 * Yes when the server did not answer (no status), failed (5xx), wants the
 * user signed in again (401) or is rate limiting (429). Every other 4xx is the
 * server's final word on that request: it answers the same next time.
 * Ticket undo keeps or drops an entry by this rule after a failed request;
 * admin undo applies the same one (`isFinalFailure`, src/lib/admin-undo.ts).
 */
export function isRetryableStatus(status: number | undefined): boolean {
  return status === undefined || status >= 500 || status === 401 || status === 429
}

/** The HTTP status an error carries (`HttpError`, `TicketBatchError`), if it carries one. */
export function statusOfError(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined
  return typeof error.status === 'number' ? error.status : undefined
}

/**
 * The server's own message when it refused a request; undefined when it did
 * not answer (a network error), whose text means nothing to the user.
 */
export function serverMessage(error: unknown): string | undefined {
  return error instanceof HttpError ? error.message : undefined
}

/** How many times a failed query is retried when the failure may be transient. */
export const MAX_QUERY_RETRIES = 3

/**
 * React Query `retry` rule: never after a 4xx, otherwise up to
 * `MAX_QUERY_RETRIES` times (React Query's own default count).
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isClientHttpError(error)) return false
  return failureCount < MAX_QUERY_RETRIES
}
