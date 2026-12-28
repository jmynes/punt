/**
 * Integration tests for ticket number allocation under concurrency
 * (real test database, auth mocked).
 *
 * Several tickets created in one project at the same moment must each get
 * their own number: the paste and undo-delete paths send their creates in
 * parallel.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'ticket-race-test-project'
const PROJECT_KEY = 'TRACE'
const SOURCE_PROJECT_ID = 'ticket-race-test-source'
const SOURCE_PROJECT_KEY = 'TRSRC'
const COLUMN_ID = 'ticket-race-test-column'
const SOURCE_COLUMN_ID = 'ticket-race-test-source-column'
const USER_ID = 'ticket-race-test-user'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'ticket-race-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn(async (key: string) => {
    if (key === 'TRACE') return 'ticket-race-test-project'
    if (key === 'TRSRC') return 'ticket-race-test-source'
    throw new Error('Project not found')
  }),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))

import { executeTool } from '@/lib/chat/executor'
import { POST as MOVE } from '../[ticketId]/move/route'
import { POST as CREATE } from '../route'

const PARALLEL = 6

function jsonRequest(body: unknown) {
  return new Request('http://localhost/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function createTicket(title: string) {
  const response = await CREATE(jsonRequest({ title, columnId: COLUMN_ID }), {
    params: Promise.resolve({ projectId: PROJECT_KEY }),
  })
  return { status: response.status, body: await response.json() }
}

async function moveTicket(ticketId: string) {
  const response = await MOVE(jsonRequest({ targetProjectId: PROJECT_KEY }), {
    params: Promise.resolve({ projectId: SOURCE_PROJECT_KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

/** Numbers of the tickets in the target project, ascending. */
async function storedNumbers() {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID },
    select: { number: true },
    orderBy: { number: 'asc' },
  })
  return tickets.map((t) => t.number)
}

/** Positions of the tickets in the target column, ascending. */
async function storedOrders() {
  const tickets = await db.ticket.findMany({
    where: { columnId: COLUMN_ID },
    select: { order: true },
    orderBy: { order: 'asc' },
  })
  return tickets.map((t) => t.order)
}

function range(from: number, count: number) {
  return Array.from({ length: count }, (_, i) => from + i)
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, SOURCE_PROJECT_ID] } } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

// Every create commits on its own and creates in one project run one at a
// time, so a slow disk (a shared database server under load) adds up quickly.
describe('ticket numbers under concurrent creation', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await cleanup()
    await db.user.create({
      data: { id: USER_ID, username: 'ticket-race-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Race',
        key: PROJECT_KEY,
        columns: { create: { id: COLUMN_ID, name: 'To Do', order: 0 } },
      },
    })
  })

  afterEach(cleanup)

  describe('POST /tickets', () => {
    it('numbers tickets created one after another 1, 2, 3', async () => {
      const a = await createTicket('a')
      const b = await createTicket('b')
      const c = await createTicket('c')

      expect([a.body.number, b.body.number, c.body.number]).toEqual([1, 2, 3])
      expect([a.body.order, b.body.order, c.body.order]).toEqual([0, 1, 2])
    })

    it('saves every ticket when several are created at the same time', async () => {
      const results = await Promise.all(
        range(0, PARALLEL).map((i) => createTicket(`parallel ${i}`)),
      )

      expect(results.map((r) => r.status)).toEqual(range(0, PARALLEL).map(() => 201))
      expect(results.map((r) => r.body.number).sort((a, b) => a - b)).toEqual(range(1, PARALLEL))
      expect(await storedNumbers()).toEqual(range(1, PARALLEL))
      // Positions in the column come from the same allocation and must not tie
      expect(await storedOrders()).toEqual(range(0, PARALLEL))
    })

    it('continues after the highest existing number when creates race', async () => {
      await db.ticket.create({
        data: {
          title: 'existing',
          number: 41,
          order: 7,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
        },
      })

      const results = await Promise.all(
        range(0, PARALLEL).map((i) => createTicket(`parallel ${i}`)),
      )

      expect(results.map((r) => r.status)).toEqual(range(0, PARALLEL).map(() => 201))
      expect(await storedNumbers()).toEqual([41, ...range(42, PARALLEL)])
      expect(await storedOrders()).toEqual([7, ...range(8, PARALLEL)])
    })

    it('keeps numbering correct across repeated parallel batches', async () => {
      for (let round = 0; round < 2; round++) {
        const results = await Promise.all(
          range(0, PARALLEL).map((i) => createTicket(`round ${round} #${i}`)),
        )
        expect(results.map((r) => r.status)).toEqual(range(0, PARALLEL).map(() => 201))
      }

      expect(await storedNumbers()).toEqual(range(1, PARALLEL * 2))
    })
  })

  describe('POST /tickets/[ticketId]/move', () => {
    it('gives distinct numbers to tickets moved into a project at the same time', async () => {
      await db.project.create({
        data: {
          id: SOURCE_PROJECT_ID,
          name: 'Source',
          key: SOURCE_PROJECT_KEY,
          columns: { create: { id: SOURCE_COLUMN_ID, name: 'To Do', order: 0 } },
        },
      })
      await createTicket('already here')
      const sourceTickets = await Promise.all(
        range(1, PARALLEL).map((number) =>
          db.ticket.create({
            data: {
              title: `source ${number}`,
              number,
              order: number,
              projectId: SOURCE_PROJECT_ID,
              columnId: SOURCE_COLUMN_ID,
            },
            select: { id: true },
          }),
        ),
      )

      const results = await Promise.all(sourceTickets.map((t) => moveTicket(t.id)))

      expect(results.map((r) => r.status)).toEqual(range(0, PARALLEL).map(() => 200))
      expect(await storedNumbers()).toEqual(range(1, PARALLEL + 1))
      expect(await db.ticket.count({ where: { projectId: SOURCE_PROJECT_ID } })).toBe(0)
    })

    it('gives distinct numbers when moves and creates race', async () => {
      await db.project.create({
        data: {
          id: SOURCE_PROJECT_ID,
          name: 'Source',
          key: SOURCE_PROJECT_KEY,
          columns: { create: { id: SOURCE_COLUMN_ID, name: 'To Do', order: 0 } },
        },
      })
      const sourceTickets = await Promise.all(
        range(1, 3).map((number) =>
          db.ticket.create({
            data: {
              title: `source ${number}`,
              number,
              order: number,
              projectId: SOURCE_PROJECT_ID,
              columnId: SOURCE_COLUMN_ID,
            },
            select: { id: true },
          }),
        ),
      )

      const results = await Promise.all([
        ...sourceTickets.map((t) => moveTicket(t.id)),
        ...range(0, 3).map((i) => createTicket(`parallel ${i}`)),
      ])

      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 201, 201, 201])
      expect(await storedNumbers()).toEqual(range(1, 6))
    })
  })

  describe('chat create_ticket tool', () => {
    it('saves every ticket when the tool runs several times at once', async () => {
      const role = await db.role.create({
        data: { name: 'Owner', color: '#000000', permissions: [], projectId: PROJECT_ID },
        select: { id: true },
      })
      await db.projectMember.create({
        data: { userId: USER_ID, projectId: PROJECT_ID, roleId: role.id },
      })

      const results = await Promise.all(
        range(0, PARALLEL).map((i) =>
          executeTool('create_ticket', { projectKey: PROJECT_KEY, title: `chat ${i}` }, USER_ID),
        ),
      )

      expect(results.filter((r) => !r.success)).toEqual([])
      expect(await storedNumbers()).toEqual(range(1, PARALLEL))
    })
  })
})
