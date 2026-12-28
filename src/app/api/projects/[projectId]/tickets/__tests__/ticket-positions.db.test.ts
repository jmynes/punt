/**
 * Integration tests for ticket positions (real test database, auth mocked).
 *
 * A ticket's `order` is its rank in the project. Whatever moves a ticket, no
 * two tickets of a column may share a position afterwards, the ranks of the
 * project stay 0..n-1, and every column shows the order that was asked for.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'ticket-positions-test-project'
const PROJECT_KEY = 'TPOS'
const USER_ID = 'ticket-positions-test-user'
const COLUMNS = { todo: 'tpos-col-todo', doing: 'tpos-col-doing', review: 'tpos-col-review' }
type ColumnName = keyof typeof COLUMNS

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'ticket-positions-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('ticket-positions-test-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))

import { PATCH as PATCH_ONE } from '../[ticketId]/route'
import { POST as CREATE, PATCH as PATCH_MANY } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ticketId = (name: string) => `tpos-${name}`
const ticketName = (id: string) => id.replace(/^tpos-/, '')

function jsonRequest(method: string, body: unknown) {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** PATCH /tickets/[ticketId] */
async function patchTicket(name: string, body: Record<string, unknown>) {
  const response = await PATCH_ONE(jsonRequest('PATCH', body), {
    params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: ticketId(name) }),
  })
  return { status: response.status, body: await response.json() }
}

/** PATCH /tickets (several tickets at once) */
async function patchTickets(body: Record<string, unknown>) {
  const response = await PATCH_MANY(jsonRequest('PATCH', body), {
    params: Promise.resolve({ projectId: PROJECT_KEY }),
  })
  return { status: response.status, body: await response.json() }
}

async function createTicket(title: string, column: ColumnName) {
  const response = await CREATE(jsonRequest('POST', { title, columnId: COLUMNS[column] }), {
    params: Promise.resolve({ projectId: PROJECT_KEY }),
  })
  return { status: response.status, body: await response.json() }
}

let nextNumber = 1

/**
 * Create tickets with the given positions. `[name, order]` pairs, or names
 * alone to continue from the highest position used so far.
 */
async function seed(layout: Partial<Record<ColumnName, Array<string | [string, number]>>>) {
  let nextOrder = 0
  const data = []
  for (const [column, tickets] of Object.entries(layout) as Array<
    [ColumnName, Array<string | [string, number]>]
  >) {
    for (const entry of tickets) {
      const [name, order] = typeof entry === 'string' ? [entry, nextOrder] : entry
      nextOrder = Math.max(nextOrder, order + 1)
      data.push({
        id: ticketId(name),
        title: name,
        number: nextNumber++,
        order,
        projectId: PROJECT_ID,
        columnId: COLUMNS[column],
        // Older tickets first, so ties resolve in the order they are listed
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, data.length)),
      })
    }
  }
  await db.ticket.createMany({ data })
}

/** The tickets of each column, top to bottom, as the board shows them. */
async function board() {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID },
    select: { id: true, columnId: true, order: true },
    orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
  })
  const columns: Record<ColumnName, string[]> = { todo: [], doing: [], review: [] }
  for (const ticket of tickets) {
    const column = (Object.keys(COLUMNS) as ColumnName[]).find(
      (name) => COLUMNS[name] === ticket.columnId,
    )
    if (column) columns[column].push(ticketName(ticket.id))
  }
  return columns
}

/** Every ticket of the project in rank order. */
async function ranking() {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID },
    select: { id: true, order: true },
    orderBy: [{ order: 'asc' }, { number: 'asc' }],
  })
  return tickets.map((ticket) => [ticketName(ticket.id), ticket.order] as const)
}

/** Positions shared by more than one ticket of a column (the bug). */
async function columnTies() {
  const groups = await db.ticket.groupBy({
    by: ['columnId', 'order'],
    where: { projectId: PROJECT_ID },
    _count: { _all: true },
  })
  return groups.filter((group) => group._count._all > 1)
}

/** No ties in any column, and the project's ranks are exactly 0..n-1. */
async function expectCleanPositions() {
  expect(await columnTies()).toEqual([])
  const orders = (await ranking()).map(([, order]) => order)
  expect(orders).toEqual(orders.map((_, index) => index))
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('ticket positions', () => {
  beforeEach(async () => {
    await cleanup()
    nextNumber = 1
    await db.user.create({
      data: { id: USER_ID, username: 'ticket-positions-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Positions',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: COLUMNS.todo, name: 'To Do', order: 0 },
            { id: COLUMNS.doing, name: 'In Progress', order: 1 },
            { id: COLUMNS.review, name: 'Review', order: 2 },
          ],
        },
      },
    })
  })

  afterEach(cleanup)

  describe('moving one ticket to another column', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['e', 'f', 'g'] })
    })

    it('to the top', async () => {
      const { status } = await patchTicket('b', {
        columnId: COLUMNS.doing,
        beforeTicketId: ticketId('e'),
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['a', 'c'], doing: ['b', 'e', 'f', 'g'], review: [] })
      await expectCleanPositions()
    })

    it('to the middle', async () => {
      const { status } = await patchTicket('b', {
        columnId: COLUMNS.doing,
        beforeTicketId: ticketId('g'),
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['a', 'c'], doing: ['e', 'f', 'b', 'g'], review: [] })
      await expectCleanPositions()
    })

    it('to the bottom', async () => {
      const { status } = await patchTicket('a', {
        columnId: COLUMNS.doing,
        afterTicketId: ticketId('g'),
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['b', 'c'], doing: ['e', 'f', 'g', 'a'], review: [] })
      await expectCleanPositions()
    })

    it('to the bottom when only the column is given', async () => {
      // A status change from the drawer, the MCP move_ticket tool
      const { status } = await patchTicket('a', { columnId: COLUMNS.doing })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['b', 'c'], doing: ['e', 'f', 'g', 'a'], review: [] })
      await expectCleanPositions()
    })

    it('into an empty column', async () => {
      const { status } = await patchTicket('b', { columnId: COLUMNS.review })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['a', 'c'], doing: ['e', 'f', 'g'], review: ['b'] })
      await expectCleanPositions()
    })

    it('answers with the position the ticket ended up at', async () => {
      const { body } = await patchTicket('b', {
        columnId: COLUMNS.doing,
        beforeTicketId: ticketId('e'),
      })

      const stored = await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })
      expect(body.order).toBe(stored.order)
      expect(body.columnId).toBe(COLUMNS.doing)
    })

    it('refuses a neighbour that is not in the project', async () => {
      const { status } = await patchTicket('b', {
        columnId: COLUMNS.doing,
        beforeTicketId: 'tpos-missing',
      })

      expect(status).toBe(400)
      expect(await board()).toEqual({ todo: ['a', 'b', 'c'], doing: ['e', 'f', 'g'], review: [] })
    })
  })

  describe('the `order` field of PATCH /tickets/[ticketId] (older clients)', () => {
    it('does not tie with the ticket that had that position', async () => {
      // What the board sent for a drag to the top of a column numbered 0..n-1
      await seed({
        todo: [
          ['a', 0],
          ['b', 1],
          ['c', 2],
        ],
        doing: [
          ['e', 0],
          ['f', 1],
          ['g', 2],
        ],
      })

      const { status } = await patchTicket('b', { columnId: COLUMNS.doing, order: 0 })

      expect(status).toBe(200)
      const { todo, doing } = await board()
      expect(todo).toEqual(['a', 'c'])
      expect(doing[0]).toBe('b')
      expect(doing.slice(1)).toEqual(['e', 'f', 'g'])
      await expectCleanPositions()
    })

    it('is the rank in the project: sending back the stored value changes nothing', async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['e', 'f', 'g'] })
      const before = await ranking()

      // Undo of a field edit sends the whole ticket back, `order` included
      const { status } = await patchTicket('f', { title: 'renamed', order: 4 })

      expect(status).toBe(200)
      expect(await ranking()).toEqual(before)
    })

    it('puts the ticket at that rank and shifts the others', async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['e', 'f', 'g'] })

      const { status, body } = await patchTicket('g', { order: 3 })

      expect(status).toBe(200)
      expect(body.order).toBe(3)
      expect(await board()).toEqual({ todo: ['a', 'b', 'c'], doing: ['g', 'e', 'f'], review: [] })
      await expectCleanPositions()
    })
  })

  describe('moving one ticket within its column', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c', 'd'], doing: ['e'] })
    })

    it('up', async () => {
      const { status } = await patchTicket('d', { beforeTicketId: ticketId('b') })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['a', 'd', 'b', 'c'], doing: ['e'], review: [] })
      await expectCleanPositions()
    })

    it('down', async () => {
      const { status } = await patchTicket('a', { afterTicketId: ticketId('c') })

      expect(status).toBe(200)
      expect(await board()).toEqual({ todo: ['b', 'c', 'a', 'd'], doing: ['e'], review: [] })
      await expectCleanPositions()
    })

    it('to the top and to the bottom', async () => {
      await patchTicket('c', { beforeTicketId: ticketId('a') })
      await patchTicket('b', { afterTicketId: ticketId('d') })

      expect(await board()).toEqual({ todo: ['c', 'a', 'd', 'b'], doing: ['e'], review: [] })
      await expectCleanPositions()
    })
  })

  describe('moving several tickets', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c', 'd', 'e'], doing: ['x', 'y', 'z'] })
    })

    it('places them in the order of the request and renumbers the column they left', async () => {
      const { status, body } = await patchTickets({
        ticketIds: [ticketId('b'), ticketId('d')],
        toColumnId: COLUMNS.doing,
        beforeTicketId: ticketId('y'),
      })

      expect(status).toBe(200)
      expect(body.tickets.map((t: { id: string }) => ticketName(t.id))).toEqual(['b', 'd'])
      expect(await board()).toEqual({
        todo: ['a', 'c', 'e'],
        doing: ['x', 'b', 'd', 'y', 'z'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('keeps a request that is out of display order in the order it was sent', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('e'), ticketId('a'), ticketId('c')],
        toColumnId: COLUMNS.doing,
        afterTicketId: ticketId('z'),
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({
        todo: ['b', 'd'],
        doing: ['x', 'y', 'z', 'e', 'a', 'c'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('accepts an index in the target column (newOrder, older clients and the API)', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('a'), ticketId('b')],
        toColumnId: COLUMNS.doing,
        newOrder: 1,
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({
        todo: ['c', 'd', 'e'],
        doing: ['x', 'a', 'b', 'y', 'z'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('appends when the index is past the end of the column', async () => {
      await patchTickets({
        ticketIds: [ticketId('a'), ticketId('b')],
        toColumnId: COLUMNS.doing,
        newOrder: 99,
      })

      expect(await board()).toEqual({
        todo: ['c', 'd', 'e'],
        doing: ['x', 'y', 'z', 'a', 'b'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('moves tickets from several columns into one', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('a'), ticketId('y'), ticketId('e')],
        toColumnId: COLUMNS.review,
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({
        todo: ['b', 'c', 'd'],
        doing: ['x', 'z'],
        review: ['a', 'y', 'e'],
      })
      await expectCleanPositions()
    })

    it('reorders them inside their column when no column is given', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('d'), ticketId('b')],
        beforeTicketId: ticketId('a'),
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({
        todo: ['d', 'b', 'a', 'c', 'e'],
        doing: ['x', 'y', 'z'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('applies several placements in one request, each on the result of the one before', async () => {
      const { status } = await patchTickets({
        placements: [
          { ticketIds: [ticketId('x')], toColumnId: COLUMNS.todo, beforeTicketId: ticketId('a') },
          { ticketIds: [ticketId('e')], afterTicketId: ticketId('x') },
          { ticketIds: [ticketId('c')], toColumnId: COLUMNS.doing, afterTicketId: ticketId('z') },
        ],
      })

      expect(status).toBe(200)
      expect(await board()).toEqual({
        todo: ['x', 'e', 'a', 'b', 'd'],
        doing: ['y', 'z', 'c'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('refuses a neighbour that is one of the moved tickets', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('a'), ticketId('b')],
        toColumnId: COLUMNS.doing,
        beforeTicketId: ticketId('b'),
      })

      expect(status).toBe(400)
      expect((await board()).todo).toEqual(['a', 'b', 'c', 'd', 'e'])
    })

    it('refuses tickets of another project', async () => {
      const { status } = await patchTickets({
        ticketIds: [ticketId('a'), 'tpos-missing'],
        toColumnId: COLUMNS.doing,
      })

      expect(status).toBe(400)
      expect((await board()).todo).toEqual(['a', 'b', 'c', 'd', 'e'])
    })
  })

  describe('positions that already tie', () => {
    beforeEach(async () => {
      // Two columns numbered on their own, with ties inside each
      await seed({
        todo: [
          ['a', 0],
          ['b', 0],
          ['c', 1],
          ['d', 1],
          ['e', 5],
        ],
        doing: [
          ['x', 0],
          ['y', 2],
          ['z', 2],
        ],
      })
    })

    it('are repaired by the next move in the project', async () => {
      const { status } = await patchTicket('e', { beforeTicketId: ticketId('a') })

      expect(status).toBe(200)
      // Tied tickets fall back to the older update first; the rest keep their order
      expect(await board()).toEqual({
        todo: ['e', 'a', 'b', 'c', 'd'],
        doing: ['x', 'y', 'z'],
        review: [],
      })
      await expectCleanPositions()
    })

    it('are left alone by an edit that does not move the ticket', async () => {
      const before = await ranking()

      const { status } = await patchTicket('c', { title: 'renamed' })

      expect(status).toBe(200)
      expect(await ranking()).toEqual(before)
    })
  })

  describe('requests at the same moment', () => {
    it('several moves into one column leave no ties', async () => {
      await seed({ todo: ['a', 'b', 'c', 'd', 'e', 'f'], doing: ['x', 'y'] })

      const results = await Promise.all(
        ['a', 'b', 'c', 'd', 'e', 'f'].map((name) =>
          patchTicket(name, { columnId: COLUMNS.doing, beforeTicketId: ticketId('x') }),
        ),
      )

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200])
      const { todo, doing } = await board()
      expect(todo).toEqual([])
      expect([...doing].sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'x', 'y'])
      // Every one of them went above x, and x stayed above y
      expect(doing.slice(-2)).toEqual(['x', 'y'])
      await expectCleanPositions()
    })

    it('moves with the `order` of older clients leave no ties', async () => {
      await seed({
        todo: [
          ['a', 0],
          ['b', 1],
          ['c', 2],
          ['d', 3],
        ],
        doing: [
          ['x', 0],
          ['y', 1],
        ],
      })

      const results = await Promise.all(
        ['a', 'b', 'c', 'd'].map((name) =>
          patchTicket(name, { columnId: COLUMNS.doing, order: 0 }),
        ),
      )

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200])
      expect((await board()).todo).toEqual([])
      await expectCleanPositions()
    })

    it('batch moves in opposite directions leave no ties', async () => {
      await seed({ todo: ['a', 'b', 'c', 'd'], doing: ['w', 'x', 'y', 'z'] })

      const results = await Promise.all([
        patchTickets({
          ticketIds: [ticketId('a'), ticketId('c')],
          toColumnId: COLUMNS.doing,
          newOrder: 0,
        }),
        patchTickets({
          ticketIds: [ticketId('x'), ticketId('z')],
          toColumnId: COLUMNS.todo,
          newOrder: 0,
        }),
        patchTicket('b', { afterTicketId: ticketId('d') }),
        patchTicket('w', { columnId: COLUMNS.review }),
      ])

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200])
      const { todo, doing, review } = await board()
      expect([...todo].sort()).toEqual(['b', 'd', 'x', 'z'])
      expect([...doing].sort()).toEqual(['a', 'c', 'y'])
      expect(review).toEqual(['w'])
      // Each request's own tickets keep the order it asked for
      expect(doing.indexOf('a')).toBeLessThan(doing.indexOf('c'))
      expect(todo.indexOf('x')).toBeLessThan(todo.indexOf('z'))
      expect(todo.indexOf('d')).toBeLessThan(todo.indexOf('b'))
      await expectCleanPositions()
    })

    it('moves and creates together leave no ties', async () => {
      await seed({ todo: ['a', 'b', 'c', 'd'], doing: ['x', 'y'] })

      const results = await Promise.all([
        patchTicket('a', { columnId: COLUMNS.doing, afterTicketId: ticketId('y') }),
        createTicket('new 1', 'doing'),
        patchTicket('b', { columnId: COLUMNS.doing, beforeTicketId: ticketId('x') }),
        createTicket('new 2', 'doing'),
        patchTickets({ ticketIds: [ticketId('c'), ticketId('d')], toColumnId: COLUMNS.doing }),
        createTicket('new 3', 'todo'),
      ])

      expect(results.map((r) => r.status)).toEqual([200, 201, 200, 201, 200, 201])
      expect(await db.ticket.count({ where: { projectId: PROJECT_ID } })).toBe(9)
      expect(await db.ticket.count({ where: { columnId: COLUMNS.doing } })).toBe(8)
      await expectCleanPositions()
    })
  })

  describe('new tickets', () => {
    it('go to the bottom of their column and get a rank no other ticket has', async () => {
      await seed({ todo: ['a', 'b'], doing: ['x', 'y', 'z'] })

      const created = await createTicket('new', 'todo')

      expect(created.status).toBe(201)
      // One past the highest rank in the project, not in the column
      expect(created.body.order).toBe(5)
      await expectCleanPositions()
    })
  })
})
