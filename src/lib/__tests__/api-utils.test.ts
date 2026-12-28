/**
 * handleApiError: typed errors carry their own status; unknown errors are 500.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ApiError,
  ForbiddenError,
  isAllowed,
  isApiError,
  NotFoundError,
  UnauthorizedError,
} from '@/lib/api-errors'
import {
  handleApiError,
  isRecordNotFoundError,
  isUniqueConstraintError,
  missingReferencedRecord,
  missingRelatedRecord,
  rateLimitExceeded,
} from '@/lib/api-utils'

describe('typed API errors', () => {
  it.each([
    [new UnauthorizedError(), 401, 'Unauthorized'],
    [new ForbiddenError('Forbidden: Not a project member'), 403, 'Forbidden: Not a project member'],
    [new ForbiddenError('Account disabled'), 403, 'Account disabled'],
    [new NotFoundError('Project'), 404, 'Project not found'],
    [new NotFoundError('Ticket'), 404, 'Ticket not found'],
    [new ApiError(409, 'Conflict'), 409, 'Conflict'],
  ])('%o carries its status and message', (error, status, message) => {
    expect(error).toBeInstanceOf(Error)
    expect(isApiError(error)).toBe(true)
    expect(error.status).toBe(status)
    expect(error.message).toBe(message)
  })

  it('does not treat a plain error as typed', () => {
    expect(isApiError(new Error('Project not found'))).toBe(false)
    expect(isApiError({ status: 404, message: 'Project not found' })).toBe(false)
    expect(isApiError(null)).toBe(false)
  })
})

describe('isAllowed', () => {
  it('is true when the check passes and false when it refuses', async () => {
    expect(await isAllowed(Promise.resolve(true))).toBe(true)
    expect(await isAllowed(Promise.reject(new ForbiddenError('Forbidden: nope')))).toBe(false)
  })

  it.each([
    ['not signed in', new UnauthorizedError()],
    ['a missing project', new NotFoundError('Project')],
    ['a failure', new Error('database unavailable')],
  ])('does not mistake %s for a refusal', async (_label, error) => {
    await expect(isAllowed(Promise.reject(error))).rejects.toBe(error)
  })
})

describe('handleApiError', () => {
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleError.mockRestore()
  })

  it.each([
    [new UnauthorizedError(), 401, 'Unauthorized'],
    [
      new ForbiddenError('Forbidden: System admin required'),
      403,
      'Forbidden: System admin required',
    ],
    [new ForbiddenError('Account disabled'), 403, 'Account disabled'],
    [new NotFoundError('Project'), 404, 'Project not found'],
    [new NotFoundError('Sprint'), 404, 'Sprint not found'],
  ])('maps %o to its status without logging', async (error, status, message) => {
    const response = handleApiError(error, 'do something')

    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: message })
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('still maps plain errors with the helper messages', async () => {
    expect(handleApiError(new Error('Unauthorized'), 'x').status).toBe(401)
    const forbidden = handleApiError(new Error('Forbidden: Admin role required'), 'x')
    expect(forbidden.status).toBe(403)
    expect(await forbidden.json()).toEqual({ error: 'Forbidden: Admin role required' })
  })

  it('answers 500 and logs anything else, without leaking the message', async () => {
    const response = handleApiError(new Error('connection refused at 10.0.0.1'), 'fetch things')

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
    expect(consoleError).toHaveBeenCalledWith('Failed to fetch things:', expect.any(Error))
  })

  it('does not turn an arbitrary "not found" message into a 404', () => {
    // Only the typed error is trusted: a library error that happens to say
    // "not found" is still a server fault.
    expect(handleApiError(new Error('Project not found'), 'x').status).toBe(500)
    expect(handleApiError('Project not found', 'x').status).toBe(500)
  })
})

describe('isUniqueConstraintError', () => {
  it('recognises a Prisma P2002 error by its code alone', () => {
    // Prisma 7 with a driver adapter: there is no meta.target any more
    const error = Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { driverAdapterError: { cause: { kind: 'UniqueConstraintViolation' } } },
    })
    expect(isUniqueConstraintError(error)).toBe(true)
    expect(isUniqueConstraintError({ code: 'P2002' })).toBe(true)
  })

  it('rejects everything else', () => {
    expect(isUniqueConstraintError(Object.assign(new Error('x'), { code: 'P2025' }))).toBe(false)
    expect(isUniqueConstraintError(new Error('Unique constraint failed'))).toBe(false)
    expect(isUniqueConstraintError(null)).toBe(false)
    expect(isUniqueConstraintError(undefined)).toBe(false)
    expect(isUniqueConstraintError('P2002')).toBe(false)
  })
})

describe('a write to a row that no longer exists (Prisma P2025)', () => {
  // The shape of PrismaClientKnownRequestError that matters here
  const recordNotFound = Object.assign(new Error('No record was found for an update.'), {
    code: 'P2025',
    meta: { modelName: 'Label' },
  })

  it('isRecordNotFoundError recognises the code only', () => {
    expect(isRecordNotFoundError(recordNotFound)).toBe(true)
    expect(isRecordNotFoundError({ code: 'P2025' })).toBe(true)
    expect(isRecordNotFoundError({ code: 'P2002' })).toBe(false)
    expect(isRecordNotFoundError(new Error('No record was found for an update.'))).toBe(false)
    expect(isRecordNotFoundError(null)).toBe(false)
  })

  it('handleApiError answers 404 instead of 500, and leaves a trace', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const response = handleApiError(recordNotFound, 'delete label')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found: this item no longer exists' })
    expect(consoleError).not.toHaveBeenCalled()
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('delete label'))
    consoleError.mockRestore()
    consoleWarn.mockRestore()
  })

  // The real errors come from the database in api-utils-missing-relation.db.test.ts
  describe('missingRelatedRecord', () => {
    const p2025 = (meta?: unknown) => Object.assign(new Error('x'), { code: 'P2025', meta })

    it('is null when the row being written is the missing one', () => {
      expect(missingRelatedRecord(recordNotFound)).toBeNull()
      expect(
        missingRelatedRecord(p2025({ modelName: 'Ticket', operation: 'an update' })),
      ).toBeNull()
      expect(
        missingRelatedRecord(
          p2025({ model: 'Ticket', relation: 'LabelToTicket', operation: 'a connect' }),
        ),
      ).toBeNull()
      expect(
        missingRelatedRecord(p2025({ model: 'Column', operation: 'a nested update' })),
      ).toBeNull()
    })

    it('is null without metadata, and for other errors', () => {
      expect(missingRelatedRecord(p2025())).toBeNull()
      expect(missingRelatedRecord(p2025(null))).toBeNull()
      expect(missingRelatedRecord(p2025('expectedRows'))).toBeNull()
      expect(missingRelatedRecord({ code: 'P2002', meta: { expectedRows: 1 } })).toBeNull()
      expect(missingRelatedRecord(new Error('x'))).toBeNull()
      expect(missingRelatedRecord(null)).toBeNull()
    })

    it('recognises records that could not be connected', () => {
      expect(missingRelatedRecord(p2025({ modelName: 'Ticket', expectedRows: 2 }))).toEqual({
        what: 'record',
        message: 'One of the selected items no longer exists',
      })
    })

    it('names the model of a to-one connect, in words', () => {
      const nested = (model: unknown) =>
        missingRelatedRecord(p2025({ modelName: 'Ticket', model, operation: 'a nested connect' }))

      expect(nested('User')?.message).toBe('The selected user no longer exists')
      expect(nested('ProjectMember')?.message).toBe('The selected project member no longer exists')
      expect(nested('')).toBeNull()
      expect(nested(undefined)).toBeNull()
    })

    it('handleApiError answers it with 400 and leaves a trace', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const response = handleApiError(
        p2025({ modelName: 'Ticket', model: 'Sprint', operation: 'a nested connect' }),
        'update ticket',
      )

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'The selected sprint no longer exists' })
      expect(consoleWarn).toHaveBeenCalledWith(
        'Failed to update ticket: a related sprint no longer exists (P2025)',
      )
      consoleWarn.mockRestore()
    })
  })

  it('handleApiError still answers 500 for other database errors', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const foreignKey = Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' })

    expect(handleApiError(foreignKey, 'delete label').status).toBe(500)
    consoleError.mockRestore()
  })
})

describe('rateLimitExceeded', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-28T10:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const resetAt = new Date('2026-12-28T10:14:30.000Z')

  it('says when to try again, in the body and in the headers', async () => {
    const response = rateLimitExceeded({ remaining: 0, resetAt })

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: 'Too many requests. Please try again in 15 minutes.',
      retryAfter: '2026-12-28T10:14:30.000Z',
    })
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(response.headers.get('X-RateLimit-Reset')).toBe('2026-12-28T10:14:30.000Z')
    expect(response.headers.get('Retry-After')).toBe('870')
  })

  it('takes another message and keeps every other field and header', async () => {
    const response = rateLimitExceeded(
      { remaining: 0, resetAt },
      { message: 'Too many registration attempts. Please try again later.' },
    )

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: 'Too many registration attempts. Please try again later.',
      retryAfter: '2026-12-28T10:14:30.000Z',
    })
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(response.headers.get('X-RateLimit-Reset')).toBe('2026-12-28T10:14:30.000Z')
    expect(response.headers.get('Retry-After')).toBe('870')
  })

  it('never reports a negative wait', async () => {
    const response = rateLimitExceeded({ remaining: 0, resetAt: new Date('2026-12-28T09:59:00Z') })

    expect(response.headers.get('Retry-After')).toBe('0')
    expect((await response.json()).error).toBe('Too many requests. Please try again in 0 seconds.')
  })
})

// The real errors come from the database in api-utils-missing-relation.db.test.ts
describe('a write that names a row that no longer exists by its id (Prisma P2003)', () => {
  /** A foreign key failure as Prisma 7 reports it through the node-postgres adapter. */
  const p2003 = (cause?: unknown, modelName = 'Ticket') =>
    Object.assign(new Error('Foreign key constraint violated'), {
      code: 'P2003',
      meta: { modelName, driverAdapterError: { name: 'DriverAdapterError', cause } },
    })
  const insertOrUpdate = (constraint: string) => ({
    originalCode: '23503',
    originalMessage: `insert or update on table "Ticket" violates foreign key constraint "${constraint}"`,
    kind: 'ForeignKeyConstraintViolation',
    constraint: { index: constraint },
  })

  it.each([
    ['Ticket_assigneeId_fkey', 'assignee'],
    ['Ticket_creatorId_fkey', 'reporter'],
    ['Ticket_parentId_fkey', 'parent ticket'],
    ['Ticket_sprintId_fkey', 'sprint'],
    ['TicketWatcher_userId_fkey', 'watcher'],
    ['TicketSprintHistory_sprintId_fkey', 'sprint'],
    ['ProjectMember_roleId_fkey', 'role'],
    ['Ticket_carriedFromSprintId_fkey', 'carried from sprint'],
  ])('%s: the %s is what is missing', (constraint, what) => {
    expect(missingReferencedRecord(p2003(insertOrUpdate(constraint)))).toEqual({
      what,
      message: `The selected ${what} no longer exists`,
    })
  })

  it('is null for a delete that is refused because the row is still referenced', () => {
    // PostgreSQL 18 reports a RESTRICT rule with its own code ...
    expect(
      missingReferencedRecord(
        p2003(
          {
            originalCode: '23001',
            originalMessage:
              'update or delete on table "Column" violates RESTRICT setting of foreign key constraint "Ticket_columnId_fkey" on table "Ticket"',
            kind: 'RestrictViolation',
            constraint: { index: 'Ticket_columnId_fkey' },
          },
          'Column',
        ),
      ),
    ).toBeNull()
    // ... PostgreSQL 16 and 17 with the code of every other foreign key failure
    expect(
      missingReferencedRecord(
        p2003(
          {
            originalCode: '23503',
            originalMessage:
              'update or delete on table "Column" violates foreign key constraint "Ticket_columnId_fkey" on table "Ticket"',
            kind: 'ForeignKeyConstraintViolation',
            constraint: { index: 'Ticket_columnId_fkey' },
          },
          'Column',
        ),
      ),
    ).toBeNull()
  })

  it('is null without a constraint it can read, and for other errors', () => {
    expect(missingReferencedRecord(p2003())).toBeNull()
    expect(missingReferencedRecord(p2003({ kind: 'ForeignKeyConstraintViolation' }))).toBeNull()
    expect(
      missingReferencedRecord(
        p2003({ kind: 'ForeignKeyConstraintViolation', constraint: { index: 'not a key' } }),
      ),
    ).toBeNull()
    expect(
      missingReferencedRecord(
        p2003({ kind: 'ForeignKeyConstraintViolation', constraint: { fields: ['assigneeId'] } }),
      ),
    ).toBeNull()
    expect(missingReferencedRecord({ code: 'P2003' })).toBeNull()
    expect(missingReferencedRecord({ code: 'P2003', meta: null })).toBeNull()
    expect(
      missingReferencedRecord({
        code: 'P2025',
        meta: { driverAdapterError: { cause: insertOrUpdate('Ticket_assigneeId_fkey') } },
      }),
    ).toBeNull()
    expect(missingReferencedRecord(new Error('x'))).toBeNull()
    expect(missingReferencedRecord(null)).toBeNull()
  })

  it('handleApiError answers it with 400 and leaves a trace', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = handleApiError(
      p2003(insertOrUpdate('Ticket_assigneeId_fkey')),
      'update ticket',
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'The selected assignee no longer exists' })
    expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('update ticket'))
    expect(consoleError).not.toHaveBeenCalled()
    consoleWarn.mockRestore()
    consoleError.mockRestore()
  })

  it('handleApiError still answers 500 for a foreign key failure it cannot read', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = handleApiError(p2003(), 'delete column')

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
    consoleError.mockRestore()
  })
})
