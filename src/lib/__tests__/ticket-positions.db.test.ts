/**
 * Integration tests for the server side of the ticket position rule (real
 * test database): the helper itself, the repair for databases that already
 * hold ties, and every writer of a ticket's column outside the two ticket
 * PATCH routes (commit hooks, the GitHub webhook, the chat assistant, deleting
 * a column, moving a ticket to another project).
 *
 * The ticket PATCH routes are covered in
 * `src/app/api/projects/[projectId]/tickets/__tests__/ticket-positions.db.test.ts`.
 */

import { createHash, createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'position-rule-test-project'
const PROJECT_KEY = 'PRULE'
const OTHER_PROJECT_ID = 'position-rule-test-project-2'
const OTHER_PROJECT_KEY = 'PRULB'
const USER_ID = 'position-rule-test-user'
const API_KEY = `mcp_${'7'.repeat(64)}`
const REPO_URL = 'https://github.com/position-rule-test/repo'
// The GitHub webhook only processes pushes signed with the project's secret
const WEBHOOK_SECRET = 'position-rule-webhook-secret'
const COLUMNS = { todo: 'prule-col-todo', doing: 'prule-col-doing', done: 'prule-col-done' }
type ColumnName = keyof typeof COLUMNS

const { requestHeaders } = vi.hoisted(() => ({ requestHeaders: new Map<string, string>() }))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'position-rule-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn(async (key: string) =>
    key === 'PRULB' ? 'position-rule-test-project-2' : 'position-rule-test-project',
  ),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (name: string) => requestHeaders.get(name) ?? null }),
}))

import { POST as GIT_HOOK } from '@/app/api/integrations/git-hook/route'
import { DELETE as DELETE_COLUMN } from '@/app/api/projects/[projectId]/columns/[columnId]/route'
import { POST as MOVE_TO_PROJECT } from '@/app/api/projects/[projectId]/tickets/[ticketId]/move/route'
import { POST as GITHUB_WEBHOOK } from '@/app/api/webhooks/github/route'
import { executeTool } from '@/lib/chat/executor'
import { TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import {
  countTicketTies,
  moveTicketToColumn,
  placeTickets,
  repairTicketOrders,
  TicketPlacementError,
} from '@/lib/ticket-positions'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ticketId = (name: string) => `prule-${name}`
const ticketName = (id: string) => id.replace(/^prule-/, '')

/** A fixed, old timestamp per ticket, so a changed `updatedAt` is visible. */
const seededAt = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index))

type Seed = string | [name: string, order: number] | [name: string, order: number, updatedAt: Date]

let nextNumber = 1

/**
 * Create tickets. Names alone are ranked in the order listed through the
 * whole project; a tuple sets the stored position (and the update time).
 */
async function seed(layout: Partial<Record<ColumnName, Seed[]>>, projectId = PROJECT_ID) {
  let nextOrder = 0
  const data = []
  for (const [column, tickets] of Object.entries(layout) as Array<[ColumnName, Seed[]]>) {
    for (const entry of tickets) {
      const [name, order, updatedAt] = typeof entry === 'string' ? [entry, nextOrder] : entry
      nextOrder = Math.max(nextOrder, order + 1)
      data.push({
        id: ticketId(name),
        title: name,
        number: nextNumber++,
        order,
        projectId,
        columnId: COLUMNS[column],
        updatedAt: updatedAt ?? seededAt(data.length),
      })
    }
  }
  await db.ticket.createMany({ data })
}

async function stored(projectId = PROJECT_ID) {
  return db.ticket.findMany({
    where: { projectId },
    select: { id: true, columnId: true, order: true, updatedAt: true, number: true },
    orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
  })
}

/** Each column's tickets, top to bottom, as a reload shows them. */
async function board(projectId = PROJECT_ID) {
  const columns: Record<string, string[]> = { todo: [], doing: [], done: [] }
  for (const ticket of await stored(projectId)) {
    const name = (Object.keys(COLUMNS) as ColumnName[]).find(
      (key) => COLUMNS[key] === ticket.columnId,
    )
    columns[name ?? ticket.columnId] ??= []
    columns[name ?? ticket.columnId].push(ticketName(ticket.id))
  }
  return columns
}

/** No column holds two tickets on one position, and the ranks are 0..n-1. */
async function expectCleanPositions(projectId = PROJECT_ID) {
  const tickets = await stored(projectId)
  expect(countTicketTies(tickets)).toEqual({
    columnTieGroups: 0,
    columnTiedTickets: 0,
    rankTieGroups: 0,
  })
  expect(tickets.map((t) => t.order)).toEqual(tickets.map((_, index) => index))
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, OTHER_PROJECT_ID] } } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

function hookRequest(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${url}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

describe('ticket position rule on the server', () => {
  beforeEach(async () => {
    await cleanup()
    nextNumber = 1
    requestHeaders.clear()
    await db.user.create({
      data: {
        id: USER_ID,
        username: 'position-rule-tester',
        name: 'Position Tester',
        passwordHash: 'x',
        mcpApiKey: createHash('sha256').update(API_KEY).digest('hex'),
      },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Position rule',
        key: PROJECT_KEY,
        repositoryUrl: REPO_URL,
        webhookSecret: WEBHOOK_SECRET,
        columns: {
          create: [
            { id: COLUMNS.todo, name: 'To Do', order: 0 },
            { id: COLUMNS.doing, name: 'In Progress', order: 1 },
            { id: COLUMNS.done, name: 'Done', order: 2 },
          ],
        },
        roles: { create: { id: 'prule-role', name: 'Owner', permissions: [] } },
      },
    })
    await db.projectMember.create({
      data: { userId: USER_ID, projectId: PROJECT_ID, roleId: 'prule-role' },
    })
  })

  afterEach(cleanup)

  describe('placeTickets', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['x', 'y'] })
    })

    it('writes the new positions and reports which tickets changed', async () => {
      const result = await db.$transaction(
        (tx) =>
          placeTickets(tx, PROJECT_ID, [
            { ticketIds: [ticketId('c')], columnId: COLUMNS.doing, beforeTicketId: ticketId('y') },
          ]),
        TICKET_ALLOCATION_TRANSACTION_OPTIONS,
      )

      expect(await board()).toEqual({ todo: ['a', 'b'], doing: ['x', 'c', 'y'], done: [] })
      // a b | x c y: c went from rank 2 to 3 and x from 3 to 2; y kept rank 4
      expect(result.changedIds.map(ticketName).sort()).toEqual(['c', 'x'])
      expect(result.tickets.map((t) => ticketName(t.id))).toEqual(['a', 'b', 'x', 'c', 'y'])
      await expectCleanPositions()
    })

    it('touches updatedAt of the ticket that was moved, not of the tickets it shifted', async () => {
      const before = new Map((await stored()).map((t) => [t.id, t.updatedAt.getTime()]))

      await db.$transaction(
        (tx) => placeTickets(tx, PROJECT_ID, [{ ticketIds: [ticketId('y')], rank: 0 }]),
        TICKET_ALLOCATION_TRANSACTION_OPTIONS,
      )

      for (const ticket of await stored()) {
        const moved = ticket.id === ticketId('y')
        expect(ticket.updatedAt.getTime() !== before.get(ticket.id)).toBe(moved)
      }
      expect((await stored()).map((t) => ticketName(t.id))).toEqual(['y', 'a', 'b', 'c', 'x'])
    })

    it('writes nothing when the tickets are already where they were asked to be', async () => {
      const before = await stored()

      const result = await db.$transaction(
        (tx) =>
          placeTickets(tx, PROJECT_ID, [
            { ticketIds: [ticketId('b')], afterTicketId: ticketId('a') },
          ]),
        TICKET_ALLOCATION_TRANSACTION_OPTIONS,
      )

      expect(result.changedIds).toEqual([])
      expect(await stored()).toEqual(before)
    })

    it('refuses a column of another project and leaves the tickets alone', async () => {
      await db.project.create({
        data: {
          id: OTHER_PROJECT_ID,
          name: 'Other',
          key: OTHER_PROJECT_KEY,
          columns: { create: { id: 'prulb-col', name: 'To Do', order: 0 } },
        },
      })
      const before = await stored()

      await expect(
        db.$transaction(
          (tx) =>
            placeTickets(tx, PROJECT_ID, [{ ticketIds: [ticketId('a')], columnId: 'prulb-col' }]),
          TICKET_ALLOCATION_TRANSACTION_OPTIONS,
        ),
      ).rejects.toBeInstanceOf(TicketPlacementError)

      expect(await stored()).toEqual(before)
    })

    it('does not touch tickets of another project', async () => {
      await db.project.create({
        data: {
          id: OTHER_PROJECT_ID,
          name: 'Other',
          key: OTHER_PROJECT_KEY,
          columns: { create: { id: 'prulb-col', name: 'To Do', order: 0 } },
        },
      })
      await db.ticket.createMany({
        data: [5, 5, 9].map((order, index) => ({
          id: `prulb-${index}`,
          title: `other ${index}`,
          number: index + 1,
          order,
          projectId: OTHER_PROJECT_ID,
          columnId: 'prulb-col',
        })),
      })

      await db.$transaction(
        (tx) =>
          placeTickets(tx, PROJECT_ID, [{ ticketIds: [ticketId('a')], columnId: COLUMNS.done }]),
        TICKET_ALLOCATION_TRANSACTION_OPTIONS,
      )

      expect((await stored(OTHER_PROJECT_ID)).map((t) => t.order)).toEqual([5, 5, 9])
    })
  })

  describe('repairing positions that already tie', () => {
    /** Every column numbered from 0 on its own, with ties and gaps inside. */
    async function seedTies() {
      await seed({
        todo: [
          // Three tickets on position 0: oldest update first, then lowest number
          ['t-new', 0, seededAt(50)],
          ['t-old-high', 0, seededAt(10)],
          ['t-old-low', 0, seededAt(10)],
          ['t-one', 1],
          ['t-seven', 7],
          ['t-seven-b', 7, seededAt(99)],
        ],
        doing: [
          ['d-zero', 0],
          ['d-three', 3],
          ['d-four', 4],
        ],
        done: [['z-two', 2]],
      })
      // Same update time as t-old-low, but a higher number
      await db.ticket.update({
        where: { id: ticketId('t-old-high') },
        data: { number: 900, updatedAt: seededAt(10) },
      })
    }

    it('gives every ticket its own position, tied ones by update time then number', async () => {
      await seedTies()
      expect(countTicketTies(await stored())).toEqual({
        columnTieGroups: 2,
        columnTiedTickets: 5,
        rankTieGroups: 2,
      })

      const [result] = (await repairTicketOrders(db)).filter((r) => r.projectId === PROJECT_ID)

      expect(result).toMatchObject({
        key: PROJECT_KEY,
        tickets: 10,
        columnTieGroups: 2,
        columnTiedTickets: 5,
        rankTieGroups: 2,
      })
      expect(result.renumbered).toBeGreaterThan(0)
      expect(await board()).toEqual({
        todo: ['t-old-low', 't-old-high', 't-new', 't-one', 't-seven', 't-seven-b'],
        doing: ['d-zero', 'd-three', 'd-four'],
        done: ['z-two'],
      })
      await expectCleanPositions()
    })

    it('keeps the relative order of every pair of tickets that were not tied', async () => {
      await seedTies()
      const before = await stored()

      await repairTicketOrders(db)

      const after = new Map((await stored()).map((t) => [t.id, t.order]))
      for (const first of before) {
        for (const second of before) {
          if (first.order < second.order) {
            expect(after.get(first.id)).toBeLessThan(after.get(second.id) as number)
          }
        }
      }
    })

    it('does not change updatedAt: the repair is not an edit', async () => {
      await seedTies()
      const before = new Map((await stored()).map((t) => [t.id, t.updatedAt.getTime()]))

      await repairTicketOrders(db)

      for (const ticket of await stored()) {
        expect(ticket.updatedAt.getTime()).toBe(before.get(ticket.id))
      }
    })

    it('is idempotent: a second run changes nothing', async () => {
      await seedTies()
      await repairTicketOrders(db)
      const repaired = await stored()

      const [second] = (await repairTicketOrders(db)).filter((r) => r.projectId === PROJECT_ID)

      expect(second).toMatchObject({
        renumbered: 0,
        columnTieGroups: 0,
        columnTiedTickets: 0,
        rankTieGroups: 0,
      })
      expect(await stored()).toEqual(repaired)
    })

    it('leaves a project without ties or gaps untouched', async () => {
      await seed({ todo: ['a', 'b'], doing: ['x'] })
      const before = await stored()

      const [result] = (await repairTicketOrders(db)).filter((r) => r.projectId === PROJECT_ID)

      expect(result.renumbered).toBe(0)
      expect(await stored()).toEqual(before)
    })
  })

  describe('writers outside the ticket routes', () => {
    beforeEach(async () => {
      // Positions as older versions left them: every column counted from 0
      await seed({
        todo: [
          ['a', 0],
          ['b', 1],
          ['c', 2],
        ],
        doing: [
          ['x', 0],
          ['y', 1],
        ],
        done: [
          ['p', 0],
          ['q', 1],
          ['r', 2],
        ],
      })
    })

    it('moveTicketToColumn puts the ticket at the bottom and writes the other fields with it', async () => {
      const resolvedAt = new Date('2026-05-01T12:00:00Z')

      await moveTicketToColumn(db, PROJECT_ID, ticketId('b'), COLUMNS.done, {
        resolution: 'Done',
        resolvedAt,
      })

      expect(await board()).toEqual({
        todo: ['a', 'c'],
        doing: ['x', 'y'],
        done: ['p', 'q', 'r', 'b'],
      })
      await expectCleanPositions()
      const moved = await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })
      expect(moved.resolution).toBe('Done')
      expect(moved.resolvedAt).toEqual(resolvedAt)
    })

    it('moveTicketToColumn changes nothing when the other fields cannot be written', async () => {
      const before = await stored()

      await expect(
        moveTicketToColumn(db, PROJECT_ID, ticketId('b'), COLUMNS.done, {
          assignee: { connect: { id: 'no-such-user' } },
        }),
      ).rejects.toThrow()

      expect(await stored()).toEqual(before)
    })

    it('a closing commit sent by the git hook lands at the bottom of Done', async () => {
      requestHeaders.set('X-API-Key', API_KEY)
      const number = (await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })).number

      const response = await GIT_HOOK(
        hookRequest('/api/integrations/git-hook', {
          commits: [{ message: `fixes ${PROJECT_KEY}-${number}`, sha: 'abc1234' }],
        }),
      )

      expect(response.status).toBe(200)
      expect((await response.json()).summary).toMatchObject({ closed: 1, failed: 0 })
      expect(await board()).toEqual({
        todo: ['a', 'c'],
        doing: ['x', 'y'],
        done: ['p', 'q', 'r', 'b'],
      })
      await expectCleanPositions()
      expect((await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })).resolution).toBe(
        'Done',
      )
    })

    it('a work-in-progress commit sent by the git hook lands at the bottom of In Progress', async () => {
      requestHeaders.set('X-API-Key', API_KEY)
      const number = (await db.ticket.findUniqueOrThrow({ where: { id: ticketId('a') } })).number

      const response = await GIT_HOOK(
        hookRequest('/api/integrations/git-hook', {
          commits: [{ message: `wip ${PROJECT_KEY}-${number}`, sha: 'abc1234' }],
        }),
      )

      expect((await response.json()).summary).toMatchObject({ inProgress: 1, failed: 0 })
      expect(await board()).toEqual({
        todo: ['b', 'c'],
        doing: ['x', 'y', 'a'],
        done: ['p', 'q', 'r'],
      })
      await expectCleanPositions()
    })

    it('commits pushed to GitHub move their tickets without a tie', async () => {
      const numbers = Object.fromEntries((await stored()).map((t) => [ticketName(t.id), t.number]))

      const push = {
        ref: 'refs/heads/main',
        repository: { full_name: 'position-rule-test/repo', html_url: REPO_URL },
        commits: [
          { id: 'c1', message: `closes ${PROJECT_KEY}-${numbers.c}` },
          { id: 'c2', message: `wip ${PROJECT_KEY}-${numbers.a}` },
          { id: 'c3', message: `fixes ${PROJECT_KEY}-${numbers.y}` },
        ],
      }
      const signature = createHmac('sha256', WEBHOOK_SECRET)
        .update(JSON.stringify(push))
        .digest('hex')

      const response = await GITHUB_WEBHOOK(
        hookRequest('/api/webhooks/github', push, {
          'X-GitHub-Event': 'push',
          'X-GitHub-Delivery': 'delivery-1',
          'X-Hub-Signature-256': `sha256=${signature}`,
        }),
      )

      expect(response.status).toBe(200)
      expect(await board()).toEqual({
        todo: ['b'],
        doing: ['x', 'a'],
        done: ['p', 'q', 'r', 'c', 'y'],
      })
      await expectCleanPositions()
    })

    it('a status change by the chat assistant lands at the bottom of the column', async () => {
      const number = (await db.ticket.findUniqueOrThrow({ where: { id: ticketId('a') } })).number

      const result = await executeTool(
        'update_ticket',
        { key: `${PROJECT_KEY}-${number}`, column: 'in progress', title: 'Renamed by chat' },
        USER_ID,
      )

      expect(result.success).toBe(true)
      expect(await board()).toEqual({
        todo: ['b', 'c'],
        doing: ['x', 'y', 'a'],
        done: ['p', 'q', 'r'],
      })
      await expectCleanPositions()
      expect((await db.ticket.findUniqueOrThrow({ where: { id: ticketId('a') } })).title).toBe(
        'Renamed by chat',
      )
    })

    it('an edit by the chat assistant that keeps the status keeps the position', async () => {
      const positions = async () => (await stored()).map((t) => [t.id, t.columnId, t.order]).sort()
      const before = await positions()
      const number = (await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })).number

      const result = await executeTool(
        'update_ticket',
        { key: `${PROJECT_KEY}-${number}`, column: 'to do', priority: 'high' },
        USER_ID,
      )

      expect(result.success).toBe(true)
      expect(await positions()).toEqual(before)
    })

    it('a ticket created by the chat assistant gets a position no other ticket holds', async () => {
      await repairTicketOrders(db)

      const result = await executeTool(
        'create_ticket',
        { projectKey: PROJECT_KEY, title: 'Made by chat' },
        USER_ID,
      )

      expect(result.success).toBe(true)
      const created = await db.ticket.findFirstOrThrow({ where: { title: 'Made by chat' } })
      expect(created.order).toBe(8)
      await expectCleanPositions()
    })

    it('deleting a column moves its tickets to the bottom of the other column, in their order', async () => {
      const response = await DELETE_COLUMN(
        new Request(
          `http://localhost/api/projects/${PROJECT_KEY}/columns/${COLUMNS.todo}?moveTicketsTo=${COLUMNS.doing}`,
          { method: 'DELETE' },
        ),
        { params: Promise.resolve({ projectId: PROJECT_KEY, columnId: COLUMNS.todo }) },
      )

      expect(response.status).toBe(200)
      expect(await db.column.findUnique({ where: { id: COLUMNS.todo } })).toBeNull()
      expect(await board()).toEqual({
        doing: ['x', 'y', 'a', 'b', 'c'],
        done: ['p', 'q', 'r'],
        todo: [],
      })
      await expectCleanPositions()
    })

    it('a ticket moved to another project gets the next position there', async () => {
      await db.project.create({
        data: {
          id: OTHER_PROJECT_ID,
          name: 'Other',
          key: OTHER_PROJECT_KEY,
          columns: {
            create: [
              { id: 'prulb-col', name: 'To Do', order: 0 },
              { id: 'prulb-col-2', name: 'Done', order: 1 },
            ],
          },
        },
      })
      await db.ticket.createMany({
        data: [
          { id: 'prulb-0', title: 'o0', number: 1, order: 0, columnId: 'prulb-col' },
          { id: 'prulb-1', title: 'o1', number: 2, order: 1, columnId: 'prulb-col-2' },
          { id: 'prulb-2', title: 'o2', number: 3, order: 2, columnId: 'prulb-col-2' },
        ].map((ticket) => ({ ...ticket, projectId: OTHER_PROJECT_ID })),
      })

      const response = await MOVE_TO_PROJECT(
        hookRequest(`/api/projects/${PROJECT_KEY}/tickets/${ticketId('b')}/move`, {
          targetProjectId: OTHER_PROJECT_KEY,
        }),
        { params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: ticketId('b') }) },
      )

      expect(response.status).toBe(200)
      // First column of the target project, below everything: rank 3, not 1
      const moved = await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })
      expect(moved).toMatchObject({ projectId: OTHER_PROJECT_ID, columnId: 'prulb-col', order: 3 })
      expect(countTicketTies(await stored(OTHER_PROJECT_ID)).rankTieGroups).toBe(0)
    })
  })
})
