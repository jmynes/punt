import { NextResponse } from 'next/server'
import type { ZodError } from 'zod'
import { isApiError } from '@/lib/api-errors'

/**
 * Handles common API errors and returns appropriate NextResponse.
 * Use this in catch blocks of API routes to standardize error responses.
 *
 * A typed error from `@/lib/api-errors` (thrown by the auth helpers:
 * unauthenticated, forbidden, project not found) is answered with its own
 * status and message. A Prisma write to a row that no longer exists (`P2025`,
 * see `isRecordNotFoundError`) is answered with 404. Anything else is logged
 * and answered with 500.
 *
 * @param error - The caught error
 * @param action - Description of the action that failed (for logging)
 * @returns NextResponse with appropriate status code
 */
export function handleApiError(error: unknown, action: string): NextResponse {
  if (isApiError(error)) {
    return NextResponse.json({ error: error.message }, { status: error.status })
  }
  if (isRecordNotFoundError(error)) {
    // Not a server fault, but worth a trace: a wrong id in our own code looks the same
    console.warn(`Failed to ${action}: the record no longer exists (P2025)`)
    return recordNotFoundResponse()
  }
  // Plain errors with the helpers' messages: kept for callers that still throw
  // them (and tests that mock the helpers with them).
  if (error instanceof Error) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (error.message.startsWith('Forbidden:') || error.message.includes('Forbidden')) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
  }
  console.error(`Failed to ${action}:`, error)
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
}

/**
 * True when a Prisma `update`, `delete` or `...OrThrow` found no row (code
 * `P2025`).
 *
 * Routes look a row up, answer 404 when it is missing, and then write to it.
 * Another request can delete the row in between (two tabs deleting the same
 * label, an undo racing a delete); the write then fails with `P2025`, which is
 * the same "not found", only later. `handleApiError` answers it with 404.
 */
export function isRecordNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025'
}

/** The 404 for a row that was deleted between a route's check and its write. */
export function recordNotFoundResponse(): NextResponse {
  return NextResponse.json({ error: 'Not found: this item no longer exists' }, { status: 404 })
}

/**
 * True when a Prisma write failed on a unique constraint (code `P2002`).
 *
 * Routes check for an existing row before they insert, to answer "already
 * exists" cleanly. Two requests can both pass that check; the database then
 * rejects the second insert. Catch that with this and answer the same way as
 * the pre-check, instead of letting it become a 500:
 *
 *   } catch (error) {
 *     if (isUniqueConstraintError(error)) return badRequestError('Thing already exists')
 *     throw error
 *   }
 *
 * or use `uniqueConflictToNull` below. Only the code is checked: Prisma 7 with a driver adapter no longer reports
 * `meta.target`, so the constraint that failed is not available. Wrap only the
 * one write whose conflict you are describing.
 */
export function isUniqueConstraintError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002'
}

/**
 * Awaits a Prisma write and resolves to `null`, instead of rejecting, when it
 * failed on a unique constraint. Every other error is rethrown.
 *
 *   const label = await uniqueConflictToNull(db.label.create({ data }))
 *   if (!label) return badRequestError('A label with this name already exists')
 */
export async function uniqueConflictToNull<T>(write: PromiseLike<T>): Promise<T | null> {
  try {
    return await write
  } catch (error) {
    if (isUniqueConstraintError(error)) return null
    throw error
  }
}

/**
 * Creates a validation error response from a failed Zod parse result.
 * Use this when schema.safeParse() returns success: false.
 *
 * Note: We intentionally don't expose detailed validation errors to avoid
 * leaking schema information. Detailed errors are logged server-side only.
 *
 * @param result - The failed Zod parse result (must have success: false and error property)
 * @returns NextResponse with 400 status
 */
export function validationError(result: { success: false; error: ZodError }): NextResponse {
  // Log detailed errors server-side for debugging
  console.error('Validation error:', result.error.flatten())
  // Return generic error to client to avoid leaking schema details
  return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
}

/**
 * Format a duration in milliseconds to a human-readable string.
 */
function formatWaitTime(ms: number): string {
  const seconds = Math.ceil(ms / 1000)
  if (seconds < 60) {
    return `${seconds} second${seconds === 1 ? '' : 's'}`
  }
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) {
    return `${minutes} minute${minutes === 1 ? '' : 's'}`
  }
  const hours = Math.ceil(minutes / 60)
  return `${hours} hour${hours === 1 ? '' : 's'}`
}

/**
 * Creates a rate limit exceeded response with a human-readable wait time.
 *
 * @param rateLimit - The rate limit result with remaining count and reset time
 * @returns NextResponse with 429 status and rate limit headers
 */
export function rateLimitExceeded(rateLimit: { remaining: number; resetAt: Date }): NextResponse {
  const waitMs = rateLimit.resetAt.getTime() - Date.now()
  const waitTime = formatWaitTime(Math.max(0, waitMs))

  return NextResponse.json(
    {
      error: `Too many requests. Please try again in ${waitTime}.`,
      retryAfter: rateLimit.resetAt.toISOString(),
    },
    {
      status: 429,
      headers: {
        'X-RateLimit-Remaining': String(rateLimit.remaining),
        'X-RateLimit-Reset': rateLimit.resetAt.toISOString(),
        'Retry-After': String(Math.ceil(Math.max(0, waitMs) / 1000)),
      },
    },
  )
}

/**
 * Creates a not found error response.
 *
 * @param resource - The type of resource that was not found
 * @returns NextResponse with 404 status
 */
export function notFoundError(resource: string): NextResponse {
  return NextResponse.json({ error: `${resource} not found` }, { status: 404 })
}

/**
 * Creates a bad request error response.
 *
 * @param message - The error message
 * @returns NextResponse with 400 status
 */
export function badRequestError(message: string): NextResponse {
  return NextResponse.json({ error: message }, { status: 400 })
}

/**
 * Creates a password validation error response.
 *
 * @param errors - Array of password validation error messages
 * @returns NextResponse with 400 status
 */
export function passwordValidationError(errors: string[]): NextResponse {
  return NextResponse.json(
    { error: 'Password does not meet requirements', details: errors },
    { status: 400 },
  )
}
