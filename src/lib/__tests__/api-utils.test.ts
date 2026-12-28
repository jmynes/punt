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
import { handleApiError, isRecordNotFoundError, isUniqueConstraintError } from '@/lib/api-utils'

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

  it('handleApiError still answers 500 for other database errors', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const foreignKey = Object.assign(new Error('Foreign key constraint failed'), { code: 'P2003' })

    expect(handleApiError(foreignKey, 'delete label').status).toBe(500)
    consoleError.mockRestore()
  })
})
