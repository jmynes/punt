import { describe, expect, it } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import type { TicketWithRelations } from '@/types'
import {
  hasPendingCreate,
  settlePendingCreates,
  trackPendingCreates,
  withSavedTickets,
} from '../pending-creates'

/** A create whose outcome the test decides. */
function deferredCreate() {
  let resolve!: (saved: Map<string, TicketWithRelations>) => void
  let reject!: (error: unknown) => void
  const saved = new Promise<Map<string, TicketWithRelations>>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { saved, resolve, reject }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('pending creates', () => {
  it('reports a ticket as pending until its create settles', async () => {
    const create = deferredCreate()
    trackPendingCreates(['ticket-1-a'], create.saved)
    expect(hasPendingCreate('ticket-1-a')).toBe(true)

    create.resolve(new Map([['ticket-1-a', createMockTicket({ id: 'server-1' })]]))
    await flush()

    expect(hasPendingCreate('ticket-1-a')).toBe(false)
  })

  it('waits for the create and resolves to the saved ticket', async () => {
    const create = deferredCreate()
    trackPendingCreates(['ticket-2-a', 'ticket-2-b'], create.saved)

    let settled: Map<string, TicketWithRelations | null> | undefined
    const waiting = settlePendingCreates(['ticket-2-a', 'ticket-2-b', 'not-pending']).then((r) => {
      settled = r
    })
    await flush()
    expect(settled).toBeUndefined()

    const a = createMockTicket({ id: 'server-a' })
    const b = createMockTicket({ id: 'server-b' })
    create.resolve(
      new Map([
        ['ticket-2-a', a],
        ['ticket-2-b', b],
      ]),
    )
    await waiting

    expect(settled?.get('ticket-2-a')).toBe(a)
    expect(settled?.get('ticket-2-b')).toBe(b)
    // A ticket that was not being created is not in the answer
    expect(settled?.has('not-pending')).toBe(false)
  })

  it('resolves to null for a ticket whose create failed', async () => {
    const failed = deferredCreate()
    trackPendingCreates(['ticket-3-a'], failed.saved)
    const empty = deferredCreate()
    trackPendingCreates(['ticket-3-b'], empty.saved)

    const waiting = settlePendingCreates(['ticket-3-a', 'ticket-3-b'])
    failed.reject(new Error('offline'))
    empty.resolve(new Map())

    const settled = await waiting
    expect(settled.get('ticket-3-a')).toBeNull()
    expect(settled.get('ticket-3-b')).toBeNull()
    expect(hasPendingCreate('ticket-3-a')).toBe(false)
  })

  it('answers at once when nothing is pending', async () => {
    expect(await settlePendingCreates(['real-1', 'real-2'])).toEqual(new Map())
  })

  describe('withSavedTickets', () => {
    it('swaps placeholders for the saved tickets, drops failed ones, keeps the rest', async () => {
      const create = deferredCreate()
      trackPendingCreates(['ticket-4-a', 'ticket-4-b'], create.saved)
      const saved = createMockTicket({ id: 'server-4a', number: 9 })
      const real = createMockTicket({ id: 'real-1' })

      const waiting = withSavedTickets([
        { ticket: createMockTicket({ id: 'ticket-4-a' }), columnId: 'col-1' },
        { ticket: createMockTicket({ id: 'ticket-4-b' }), columnId: 'col-1' },
        { ticket: real, columnId: 'col-2' },
      ])
      // Only the first was saved
      create.resolve(new Map([['ticket-4-a', saved]]))

      expect(await waiting).toEqual([
        { ticket: saved, columnId: 'col-1' },
        { ticket: real, columnId: 'col-2' },
      ])
    })

    it('returns the same list when none of the tickets is being created', async () => {
      const items = [{ ticket: createMockTicket({ id: 'real-1' }), columnId: 'col-1' }]
      expect(await withSavedTickets(items)).toBe(items)
    })
  })
})
