import { NextResponse } from 'next/server'
import type { ZodError } from 'zod'
import { isApiError } from '@/lib/api-errors'
import { isDatabaseError, loggableError } from '@/lib/loggable-error'

/**
 * Handles common API errors and returns appropriate NextResponse.
 * Use this in catch blocks of API routes to standardize error responses.
 *
 * A typed error from `@/lib/api-errors` (thrown by the auth helpers:
 * unauthenticated, forbidden, project not found) is answered with its own
 * status and message. A Prisma write to a row that no longer exists (`P2025`,
 * see `isRecordNotFoundError`) is answered with 404; a write that refers to
 * another row that no longer exists with 400 (the same code when the row is
 * connected, see `missingRelatedRecord`; `P2003` when it is named by its id,
 * see `missingReferencedRecord`). Anything else is logged and answered
 * with 500.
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
    const related = missingRelatedRecord(error)
    if (related) {
      console.warn(`Failed to ${action}: a related ${related.what} no longer exists (P2025)`)
      return NextResponse.json({ error: related.message }, { status: 400 })
    }
    // Not a server fault, but worth a trace: a wrong id in our own code looks the same
    console.warn(`Failed to ${action}: the record no longer exists (P2025)`)
    return recordNotFoundResponse()
  }
  const referenced = missingReferencedRecord(error)
  if (referenced) {
    console.warn(`Failed to ${action}: the ${referenced.what} no longer exists (P2003)`)
    return NextResponse.json({ error: referenced.message }, { status: 400 })
  }
  // Plain errors with the helpers' messages: kept for callers that still throw
  // them (and tests that mock the helpers with them).
  // Never a database error: its message can quote the text of a ticket.
  if (error instanceof Error && !isDatabaseError(error)) {
    if (error.message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (error.message.startsWith('Forbidden:') || error.message.includes('Forbidden')) {
      return NextResponse.json({ error: error.message }, { status: 403 })
    }
  }
  console.error(`Failed to ${action}:`, loggableError(error))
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
 *
 * Prisma uses the code as well when a write connects a row that is missing
 * while the row being written exists: see `missingRelatedRecord`.
 */
export function isRecordNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025'
}

/**
 * Tells a `P2025` about a row the write refers to (a `connect` or `set` of a
 * label, user or sprint that was deleted after the route checked it) from one
 * about the row being written, and says what is missing. Null for the latter,
 * and for anything that is not a `P2025`.
 *
 * The code is the same for both; the metadata differs (Prisma 7 with the
 * node-postgres adapter, pinned by `api-utils-missing-relation.db.test.ts`):
 *
 * - `connect`/`set` on a many-to-many relation: `{ modelName, expectedRows }`
 *   ("Expected 2 records to be connected, found only 1"). The related model
 *   is not named, so neither is it here.
 * - `connect` on a to-one relation: `{ model: 'User', relation: 'Assignee',
 *   operation: 'a nested connect', ... }`, `model` being the missing one.
 * - the row itself: `{ modelName, operation: 'an update' | 'a delete' |
 *   'a query' }`; with a `connect` in the same write, `operation: 'a connect'`.
 */
export function missingRelatedRecord(error: unknown): { what: string; message: string } | null {
  if (!isRecordNotFoundError(error)) return null
  const meta = (error as { meta?: unknown }).meta
  if (typeof meta !== 'object' || meta === null) return null
  const { expectedRows, operation, model } = meta as Record<string, unknown>

  if (operation === 'a nested connect' && typeof model === 'string' && model !== '') {
    // "ProjectMember" -> "project member"
    const what = model.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
    return { what, message: `The selected ${what} no longer exists` }
  }
  if (typeof expectedRows === 'number' && operation === undefined) {
    return { what: 'record', message: 'One of the selected items no longer exists' }
  }
  return null
}

/**
 * What a foreign key column is called where the user picks its value, when
 * that is not the column's name without "Id".
 */
const REFERENCE_NAMES: Record<string, string> = {
  'Ticket.creatorId': 'reporter',
  'Ticket.parentId': 'parent ticket',
  'TicketWatcher.userId': 'watcher',
}

/**
 * Says what is missing when a write names another row by its id
 * (`assigneeId: '...'`) and that row was deleted after the route checked it:
 * the database refuses the foreign key and Prisma reports `P2003`. Null for
 * anything else.
 *
 * `P2003` has no field for the column any more. What Prisma 7 reports with
 * the node-postgres adapter (pinned by `api-utils-missing-relation.db.test.ts`):
 *
 *   meta: { modelName: 'Ticket', driverAdapterError: { cause: {
 *     kind: 'ForeignKeyConstraintViolation', originalCode: '23503',
 *     originalMessage: 'insert or update on table "Ticket" violates foreign
 *       key constraint "Ticket_assigneeId_fkey"',
 *     constraint: { index: 'Ticket_assigneeId_fkey' } } } }
 *
 * The constraint is named `<Table>_<column>_fkey` by Prisma; the column says
 * what is missing.
 *
 * The same code is reported when a row cannot be deleted because others still
 * point at it. That is not a missing row and stays a server error: it is the
 * `RestrictViolation` kind on PostgreSQL 18, and on older servers the same
 * kind as above with a message that starts "update or delete on table".
 */
export function missingReferencedRecord(error: unknown): { what: string; message: string } | null {
  if (typeof error !== 'object' || error === null) return null
  if (!('code' in error) || error.code !== 'P2003') return null
  const meta = (error as { meta?: unknown }).meta
  if (typeof meta !== 'object' || meta === null) return null
  const cause = (meta as { driverAdapterError?: { cause?: unknown } }).driverAdapterError?.cause
  if (typeof cause !== 'object' || cause === null) return null
  const { kind, originalMessage, constraint } = cause as Record<string, unknown>

  if (kind !== 'ForeignKeyConstraintViolation') return null
  if (typeof originalMessage === 'string' && originalMessage.startsWith('update or delete')) {
    return null
  }
  const name =
    typeof constraint === 'object' && constraint !== null
      ? (constraint as { index?: unknown }).index
      : undefined
  const parsed = typeof name === 'string' ? /^([A-Za-z0-9]+)_([A-Za-z0-9]+)_fkey$/.exec(name) : null
  if (!parsed) return null
  const [, table, column] = parsed

  const what =
    REFERENCE_NAMES[`${table}.${column}`] ??
    // "carriedFromSprintId" -> "carried from sprint"
    column
      .replace(/Id$/, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
  return { what, message: `The selected ${what} no longer exists` }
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
 * Answer every request refused by a rate limit with this, so that they all
 * carry the same fields: `error` and `retryAfter` (ISO 8601) in the body, and the
 * `X-RateLimit-Remaining`, `X-RateLimit-Reset` (ISO 8601) and `Retry-After`
 * (seconds) headers.
 *
 * @param rateLimit - The rate limit result with remaining count and reset time
 * @param options.message - Replaces the default "Too many requests. Please try
 *   again in ..." text
 * @returns NextResponse with 429 status and rate limit headers
 */
export function rateLimitExceeded(
  rateLimit: { remaining: number; resetAt: Date },
  options: { message?: string } = {},
): NextResponse {
  const waitMs = rateLimit.resetAt.getTime() - Date.now()
  const waitTime = formatWaitTime(Math.max(0, waitMs))

  return NextResponse.json(
    {
      error: options.message ?? `Too many requests. Please try again in ${waitTime}.`,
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
