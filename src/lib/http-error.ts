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
