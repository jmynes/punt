/** The rule that keeps or drops an undo entry after a failed request (PUNT-468 #1). */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn() } }))

import { TicketBatchError } from '@/lib/data-provider'
import { HttpError, isRetryableStatus } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { canRetry, carryOut, failureDescription, settleFailure } from '../undo-failure'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('whether a failed request can be tried again', () => {
  it.each([
    [undefined, true],
    [500, true],
    [502, true],
    [401, true],
    [429, true],
    [400, false],
    [403, false],
    [404, false],
    [409, false],
    [410, false],
  ])('status %s: %s', (status, retryable) => {
    expect(isRetryableStatus(status)).toBe(retryable)
  })

  it('reads the status off the errors the API layer throws', () => {
    expect(canRetry(new HttpError(410, 'This undo has expired'))).toBe(false)
    expect(canRetry(new HttpError(503, 'down'))).toBe(true)
    expect(canRetry(new TicketBatchError('gone', undefined, 404))).toBe(false)
    expect(new TicketBatchError('signed out', undefined, 401).retriable).toBe(true)
    expect(new TicketBatchError('slow down', undefined, 429).retriable).toBe(true)
    // No status: the server did not answer
    expect(canRetry(new TypeError('Failed to fetch'))).toBe(true)
    expect(canRetry('boom')).toBe(true)
  })
})

describe('what the user is told', () => {
  it('names the key to press when trying again could work', () => {
    expect(failureDescription(new Error('offline'), 'undo')).toBe(
      'The server did not save it. Press Ctrl+Z to try again.',
    )
    expect(failureDescription(new HttpError(500, 'x'), 'redo')).toBe(
      'The server did not save it. Press Ctrl+Y to try again.',
    )
  })

  it("gives the server's reason and says it is over when it never can", () => {
    expect(failureDescription(new HttpError(410, 'This undo has expired'), 'undo')).toBe(
      'This undo has expired. It can no longer be undone.',
    )
    expect(failureDescription(new HttpError(404, 'Ticket not found.'), 'redo')).toBe(
      'Ticket not found. It can no longer be redone.',
    )
    expect(failureDescription(new HttpError(400, ''), 'undo')).toBe('It can no longer be undone.')
  })
})

describe('settling a failure', () => {
  const handling = () => ({
    title: 'Could not undo it',
    direction: 'undo' as const,
    keep: vi.fn(),
    drop: vi.fn(),
  })

  it('keeps the entry for a failure that can be tried again', () => {
    const h = handling()

    expect(settleFailure(new HttpError(500, 'x'), h)).toBe(true)

    expect(h.keep).toHaveBeenCalledTimes(1)
    expect(h.drop).not.toHaveBeenCalled()
    expect(showToast.error).toHaveBeenCalledWith('Could not undo it', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
  })

  it('drops it for one that cannot', () => {
    const h = handling()

    expect(settleFailure(new HttpError(410, 'This undo has expired'), h)).toBe(false)

    expect(h.drop).toHaveBeenCalledTimes(1)
    expect(h.keep).not.toHaveBeenCalled()
    expect(showToast.error).toHaveBeenCalledWith('Could not undo it', {
      description: 'This undo has expired. It can no longer be undone.',
    })
  })

  it('carryOut resolves to whether the server carried the step out', async () => {
    const h = handling()
    expect(await carryOut(async () => {}, h)).toBe(true)
    expect(showToast.error).not.toHaveBeenCalled()

    expect(
      await carryOut(async () => {
        throw new HttpError(429, 'slow down')
      }, h),
    ).toBe(false)
    expect(h.keep).toHaveBeenCalledTimes(1)
  })
})
