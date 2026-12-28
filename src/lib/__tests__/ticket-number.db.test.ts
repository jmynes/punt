/**
 * Integration tests for the per-project ticket number counter
 * (real test database).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/lib/db'
import {
  allocateTicketNumberAndOrder,
  allocateTicketNumbers,
  backfillTicketNumberCounters,
  claimTicketNumbers,
  retireTicketNumber,
  syncTicketNumberCounter,
  TICKET_ALLOCATION_TRANSACTION_OPTIONS,
  TicketRestoreConflictError,
  ticketAllocationTransactionOptions,
} from '@/lib/ticket-number'

const PROJECT_ID = 'ticket-number-test-project'
const OTHER_PROJECT_ID = 'ticket-number-test-other'
const COLUMN_ID = 'ticket-number-test-column'
const OTHER_COLUMN_ID = 'ticket-number-test-other-column'

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, OTHER_PROJECT_ID] } } })
}

/** Creates a ticket the way the app does: allocate, then insert. */
function createNumberedTicket(title: string, projectId = PROJECT_ID, columnId = COLUMN_ID) {
  return db.$transaction(async (tx) => {
    const { number, order } = await allocateTicketNumberAndOrder(tx, projectId, columnId)
    return tx.ticket.create({ data: { title, number, order, projectId, columnId } })
  }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
}

/** Inserts a ticket with a number of its own choosing, bypassing the counter. */
function insertTicket(number: number, projectId = PROJECT_ID, columnId = COLUMN_ID) {
  return db.ticket.create({
    data: { title: `ticket ${number}`, number, order: number, projectId, columnId },
  })
}

async function counter(projectId = PROJECT_ID) {
  const project = await db.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { nextTicketNumber: true },
  })
  return project.nextTicketNumber
}

function setCounter(value: number, projectId = PROJECT_ID) {
  return db.project.update({ where: { id: projectId }, data: { nextTicketNumber: value } })
}

describe('ticket number counter', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await cleanup()
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Numbers',
        key: 'TNUM',
        columns: { create: { id: COLUMN_ID, name: 'To Do', order: 0 } },
      },
    })
    await db.project.create({
      data: {
        id: OTHER_PROJECT_ID,
        name: 'Other',
        key: 'TNUMB',
        columns: { create: { id: OTHER_COLUMN_ID, name: 'To Do', order: 0 } },
      },
    })
  })

  afterEach(cleanup)

  describe('allocateTicketNumberAndOrder', () => {
    it('numbers the first tickets of a project 1, 2, 3 and moves the counter with them', async () => {
      const a = await createNumberedTicket('a')
      const b = await createNumberedTicket('b')
      const c = await createNumberedTicket('c')

      expect([a.number, b.number, c.number]).toEqual([1, 2, 3])
      expect([a.order, b.order, c.order]).toEqual([0, 1, 2])
      expect(await counter()).toBe(4)
    })

    it('counts each project separately', async () => {
      await createNumberedTicket('a')
      await createNumberedTicket('b')

      const other = await createNumberedTicket('x', OTHER_PROJECT_ID, OTHER_COLUMN_ID)

      expect(other.number).toBe(1)
      expect(await counter(OTHER_PROJECT_ID)).toBe(2)
    })

    it('never reuses the number of a deleted ticket, even the highest one', async () => {
      await createNumberedTicket('a')
      const b = await createNumberedTicket('b')
      await db.ticket.delete({ where: { id: b.id } })

      const c = await createNumberedTicket('c')

      expect(c.number).toBe(3)
    })

    it('never reuses a number after every ticket in the project was deleted', async () => {
      await createNumberedTicket('a')
      await createNumberedTicket('b')
      await db.ticket.deleteMany({ where: { projectId: PROJECT_ID } })

      const c = await createNumberedTicket('c')

      expect(c.number).toBe(3)
    })

    it('heals a counter that is lower than a number already in use', async () => {
      await insertTicket(41)
      await setCounter(1)

      const next = await createNumberedTicket('next')

      expect(next.number).toBe(42)
      expect(await counter()).toBe(43)
    })

    it('heals a counter that points at a number already in use', async () => {
      await insertTicket(5)
      await setCounter(5)

      const next = await createNumberedTicket('next')

      expect(next.number).toBe(6)
    })

    it('keeps a counter that is ahead of the highest number', async () => {
      await insertTicket(3)
      await setCounter(50)

      const next = await createNumberedTicket('next')

      expect(next.number).toBe(50)
      expect(await counter()).toBe(51)
    })

    it('gives distinct numbers to tickets created at the same time with a lagging counter', async () => {
      await insertTicket(10)
      await setCounter(2)

      const created = await Promise.all(
        ['a', 'b', 'c', 'd', 'e'].map((title) => createNumberedTicket(title)),
      )

      expect(created.map((t) => t.number).sort((x, y) => x - y)).toEqual([11, 12, 13, 14, 15])
      expect(await counter()).toBe(16)
    })

    it('does not move the counter when the transaction rolls back', async () => {
      await createNumberedTicket('a')

      await expect(
        db.$transaction(async (tx) => {
          await allocateTicketNumberAndOrder(tx, PROJECT_ID, COLUMN_ID)
          throw new Error('rolled back')
        }),
      ).rejects.toThrow('rolled back')

      expect(await counter()).toBe(2)
    })
  })

  describe('allocateTicketNumbers', () => {
    it('reserves a block of consecutive numbers and returns the first', async () => {
      await createNumberedTicket('a')

      const first = await db.$transaction((tx) => allocateTicketNumbers(tx, PROJECT_ID, 50))

      expect(first).toBe(2)
      expect(await counter()).toBe(52)
    })

    it('heals a lagging counter before reserving the block', async () => {
      await insertTicket(7)
      await setCounter(1)

      const first = await db.$transaction((tx) => allocateTicketNumbers(tx, PROJECT_ID, 3))

      expect(first).toBe(8)
      expect(await counter()).toBe(11)
    })

    it('reserves nothing for a count of zero', async () => {
      await createNumberedTicket('a')

      const first = await db.$transaction((tx) => allocateTicketNumbers(tx, PROJECT_ID, 0))

      expect(first).toBe(2)
      expect(await counter()).toBe(2)
    })
  })

  describe('syncTicketNumberCounter', () => {
    it('sets the counter to the highest number plus one on a project with gaps', async () => {
      await insertTicket(1)
      await insertTicket(2)
      await insertTicket(7)
      await setCounter(1)

      const next = await db.$transaction((tx) => syncTicketNumberCounter(tx, PROJECT_ID))

      expect(next).toBe(8)
      expect(await counter()).toBe(8)
    })

    it('is idempotent', async () => {
      await insertTicket(7)
      await setCounter(1)

      await db.$transaction((tx) => syncTicketNumberCounter(tx, PROJECT_ID))
      const again = await db.$transaction((tx) => syncTicketNumberCounter(tx, PROJECT_ID))

      expect(again).toBe(8)
      expect(await counter()).toBe(8)
    })

    it('never lowers a counter that is already ahead', async () => {
      await insertTicket(7)
      await setCounter(20)

      const next = await db.$transaction((tx) => syncTicketNumberCounter(tx, PROJECT_ID))

      expect(next).toBe(20)
      expect(await counter()).toBe(20)
    })

    it('leaves an empty project at 1', async () => {
      const next = await db.$transaction((tx) => syncTicketNumberCounter(tx, PROJECT_ID))

      expect(next).toBe(1)
    })
  })

  describe('backfillTicketNumberCounters', () => {
    it('brings every project up to date and reports what it changed', async () => {
      await insertTicket(1)
      await insertTicket(4)
      await insertTicket(9)
      await setCounter(1)
      await insertTicket(2, OTHER_PROJECT_ID, OTHER_COLUMN_ID)
      await setCounter(30, OTHER_PROJECT_ID)

      const report = await backfillTicketNumberCounters(db)

      const mine = report.find((r) => r.projectId === PROJECT_ID)
      const other = report.find((r) => r.projectId === OTHER_PROJECT_ID)
      expect(mine).toMatchObject({ key: 'TNUM', highest: 9, before: 1, after: 10 })
      expect(other).toMatchObject({ key: 'TNUMB', highest: 2, before: 30, after: 30 })
      expect(await counter()).toBe(10)
      expect(await counter(OTHER_PROJECT_ID)).toBe(30)
    })

    it('changes nothing when run a second time', async () => {
      await insertTicket(9)
      await setCounter(1)

      await backfillTicketNumberCounters(db)
      const second = await backfillTicketNumberCounters(db)

      expect(second.find((r) => r.projectId === PROJECT_ID)).toMatchObject({
        before: 10,
        after: 10,
      })
      expect(await counter()).toBe(10)
    })
  })

  describe('retireTicketNumber', () => {
    it('moves a lagging counter past the number', async () => {
      await insertTicket(12)
      await setCounter(1)

      await retireTicketNumber(db, PROJECT_ID, 12)

      expect(await counter()).toBe(13)
    })

    it('leaves a counter that is already past the number', async () => {
      await setCounter(40)

      await retireTicketNumber(db, PROJECT_ID, 12)

      expect(await counter()).toBe(40)
    })
  })

  describe('claimTicketNumbers', () => {
    function claim(claims: Array<{ id: string; number: number }>) {
      return db.$transaction((tx) => claimTicketNumbers(tx, PROJECT_ID, claims))
    }

    it('accepts numbers that were issued before and are free now', async () => {
      await createNumberedTicket('a')
      const b = await createNumberedTicket('b')
      await db.ticket.delete({ where: { id: b.id } })

      await expect(claim([{ id: b.id, number: 2 }])).resolves.toBeUndefined()
      expect(await counter()).toBe(3)
    })

    it('refuses a number another ticket is using', async () => {
      await createNumberedTicket('a')

      const error = await claim([{ id: 'ticket-number-test-ghost', number: 1 }]).catch((e) => e)

      expect(error).toBeInstanceOf(TicketRestoreConflictError)
      expect(error.message).toContain('TNUM-1')
      expect(error.message).toContain('in use')
    })

    it('refuses a number the project never issued', async () => {
      await createNumberedTicket('a')

      const error = await claim([{ id: 'ticket-number-test-ghost', number: 99 }]).catch((e) => e)

      expect(error).toBeInstanceOf(TicketRestoreConflictError)
      expect(error.message).toContain('TNUM-99')
      expect(await counter()).toBe(2)
    })

    it('refuses an id that still belongs to a ticket, in any project', async () => {
      await createNumberedTicket('a')
      const gone = await createNumberedTicket('b')
      await db.ticket.delete({ where: { id: gone.id } })
      const elsewhere = await createNumberedTicket('x', OTHER_PROJECT_ID, OTHER_COLUMN_ID)

      const error = await claim([{ id: elsewhere.id, number: 2 }]).catch((e) => e)

      expect(error).toBeInstanceOf(TicketRestoreConflictError)
      expect(error.message).toContain('TNUM-2')
    })
  })

  describe('ticketAllocationTransactionOptions', () => {
    it('gives a single ticket the standard limits', () => {
      expect(ticketAllocationTransactionOptions(1)).toEqual(TICKET_ALLOCATION_TRANSACTION_OPTIONS)
    })

    it('gives a large batch more time to finish', () => {
      const one = ticketAllocationTransactionOptions(1)
      const many = ticketAllocationTransactionOptions(500)
      expect(many.timeout).toBeGreaterThan(one.timeout)
      expect(many.maxWait).toBe(one.maxWait)
    })
  })
})
