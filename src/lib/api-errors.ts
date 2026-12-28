/**
 * Typed errors for API route handlers.
 *
 * The auth helpers (`src/lib/auth-helpers.ts`) throw these, and `handleApiError`
 * (`src/lib/api-utils.ts`) turns any `ApiError` into a response with its status,
 * so a route's catch block does not have to recognise each failure by its
 * message. Throwing a plain `Error` from a helper makes every route that does
 * not know that message answer 500.
 *
 * The messages are part of the API (they are sent as `{ error: message }`) and
 * some routes still compare them, so keep them stable.
 */
export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

/** 401: no valid session or API key. */
export class UnauthorizedError extends ApiError {
  constructor(message = 'Unauthorized') {
    super(401, message)
    this.name = 'UnauthorizedError'
  }
}

/** 403: signed in, but not allowed. Messages start with "Forbidden:" by convention. */
export class ForbiddenError extends ApiError {
  constructor(message = 'Forbidden') {
    super(403, message)
    this.name = 'ForbiddenError'
  }
}

/** 404: the named resource does not exist. The message is "<resource> not found". */
export class NotFoundError extends ApiError {
  constructor(resource: string) {
    super(404, `${resource} not found`)
    this.name = 'NotFoundError'
  }
}

/** True for a typed API error, which carries the status to answer with. */
export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError
}
