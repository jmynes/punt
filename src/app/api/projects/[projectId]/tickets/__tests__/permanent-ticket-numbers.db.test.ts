/**
 * Integration tests for permanent ticket numbers and the batch create
 * endpoint (real test database, auth mocked).
 *
 * A ticket key identifies one ticket forever: a number is never handed out
 * twice, and a deleted ticket that is restored comes back under its own
 * number and id. (What else a restore brings back, and who may ask for one,
 * is tested in ../restore/__tests__/route.db.test.ts.)
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'

const PROJECT_ID = 'ticket-perm-test-project'
const PROJECT_KEY = 'TPERM'
const OTHER_PROJECT_ID = 'ticket-perm-test-other'
const OTHER_PROJECT_KEY = 'TPOTH'
const COLUMN_ID = 'ticket-perm-test-column'
const DONE_COLUMN_ID = 'ticket-perm-test-done'
const OTHER_COLUMN_ID = 'ticket-perm-test-other-column'
const USER_ID = 'ticket-perm-test-user'

const { mockUser } = vi.hoisted(() => ({
  mockUser: { current: { id: 'ticket-perm-test-user', name: 'Tester' } as Record<string, unknown> },
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => mockUser.current),
  requireProjectByKey: vi.fn(async (key: string) => {
    if (key === 'TPERM') return 'ticket-perm-test-project'
    if (key === 'TPOTH') return 'ticket-perm-test-other'
    throw new Error('Project not found')
  }),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(undefined),
}))

import { executeTool } from '@/lib/chat/executor'
import { POST as MOVE } from '../[ticketId]/move/route'
import { DELETE } from '../[ticketId]/route'
import { POST as BATCH } from '../batch/route'
import { POST as RESTORE } from '../restore/route'
import { POST as CREATE } from '../route'

function jsonRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const projectParams = { params: Promise.resolve({ projectId: PROJECT_KEY }) }

async function createTicket(title: string, extra: Record<string, unknown> = {}) {
  const response = await CREATE(jsonRequest({ title, columnId: COLUMN_ID, ...extra }), {
    params: Promise.resolve({ projectId: PROJECT_KEY }),
  })
  return { status: response.status, body: await response.json() }
}

/** Delete a ticket. Answers with the status and the undo token of the delete. */
async function deleteTicket(ticketId: string) {
  const response = await DELETE(new Request('http://localhost/api', { method: 'DELETE' }), {
    params: Promise.resolve({ projectId: PROJECT_KEY, ticketId }),
  })
  const body = await response.json()
  return { status: response.status, undoToken: body.undoToken as string }
}

async function batch(tickets: unknown[], headers: Record<string, string> = {}) {
  const response = await BATCH(jsonRequest({ tickets }, headers), projectParams)
  return { status: response.status, body: await response.json() }
}

/** Undo deletes: the request the client sends to bring deleted tickets back. */
async function restore(undoTokens: string[]) {
  const response = await RESTORE(jsonRequest({ undoTokens }), projectParams)
  return { status: response.status, body: await response.json() }
}

async function storedNumbers(projectId = PROJECT_ID) {
  const tickets = await db.ticket.findMany({
    where: { projectId },
    select: { number: true },
    orderBy: { number: 'asc' },
  })
  return tickets.map((t) => t.number)
}

async function counter(projectId = PROJECT_ID) {
  const project = await db.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { nextTicketNumber: true },
  })
  return project.nextTicketNumber
}

function range(from: number, count: number) {
  return Array.from({ length: count }, (_, i) => from + i)
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, OTHER_PROJECT_ID] } } })
  await db.agent.deleteMany({ where: { ownerId: USER_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('permanent ticket numbers', { timeout: 120_000 }, () => {
  beforeEach(async () => {
    await cleanup()
    mockUser.current = { id: USER_ID, name: 'Tester' }
    await db.user.create({
      data: { id: USER_ID, username: 'ticket-perm-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Permanent',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: COLUMN_ID, name: 'To Do', order: 0 },
            { id: DONE_COLUMN_ID, name: 'Done', order: 1 },
          ],
        },
      },
    })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanup()
  })

  describe('a number is never handed out twice', () => {
    it('gives a new ticket a higher number after the highest ticket was deleted', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      expect((await deleteTicket(b.body.id)).status).toBe(200)

      const c = await createTicket('c')

      expect(c.body.number).toBe(3)
      expect(await storedNumbers()).toEqual([1, 3])
    })

    it('does not reuse numbers after several of the highest tickets were deleted', async () => {
      const created = []
      for (const title of ['a', 'b', 'c', 'd']) created.push(await createTicket(title))
      await deleteTicket(created[3].body.id)
      await deleteTicket(created[2].body.id)

      const next = await createTicket('next')

      expect(next.body.number).toBe(5)
    })

    it('does not reuse the number of a deleted ticket when the counter had fallen behind', async () => {
      // A counter that was never brought up to date (rows inserted directly)
      const existing = await db.ticket.create({
        data: {
          title: 'direct',
          number: 9,
          order: 0,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
        },
      })
      expect(await counter()).toBe(1)

      await deleteTicket(existing.id)
      const next = await createTicket('next')

      expect(next.body.number).toBe(10)
    })

    it('continues after the highest number when the counter is lower than it', async () => {
      await db.ticket.create({
        data: { title: 'direct', number: 41, order: 0, projectId: PROJECT_ID, columnId: COLUMN_ID },
      })

      const next = await createTicket('next')

      expect(next.body.number).toBe(42)
      expect(await counter()).toBe(43)
    })

    it('does not reuse a number in the project a ticket was moved out of', async () => {
      await db.project.create({
        data: {
          id: OTHER_PROJECT_ID,
          name: 'Other',
          key: OTHER_PROJECT_KEY,
          columns: { create: { id: OTHER_COLUMN_ID, name: 'To Do', order: 0 } },
        },
      })
      await createTicket('stays')
      const leaving = await createTicket('leaves')

      const moved = await MOVE(jsonRequest({ targetProjectId: OTHER_PROJECT_KEY }), {
        params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: leaving.body.id }),
      })
      expect(moved.status).toBe(200)
      const next = await createTicket('next')

      expect(next.body.number).toBe(3)
      // The moved ticket took the next number of the project it arrived in
      expect(await storedNumbers(OTHER_PROJECT_ID)).toEqual([1])
      expect(await counter(OTHER_PROJECT_ID)).toBe(2)
    })

    it('numbers a ticket created by the chat tool after a deleted highest ticket', async () => {
      const role = await db.role.create({
        data: { name: 'Owner', color: '#000000', permissions: [], projectId: PROJECT_ID },
        select: { id: true },
      })
      await db.projectMember.create({
        data: { userId: USER_ID, projectId: PROJECT_ID, roleId: role.id },
      })
      await createTicket('a')
      const b = await createTicket('b')
      await deleteTicket(b.body.id)

      const result = await executeTool(
        'create_ticket',
        { projectKey: PROJECT_KEY, title: 'chat' },
        USER_ID,
      )

      expect(result.success).toBe(true)
      expect(await storedNumbers()).toEqual([1, 3])
    })
  })

  describe('restoring a deleted ticket', () => {
    it('brings a single ticket back under its original number and id', async () => {
      await createTicket('a')
      const b = await createTicket('b', { description: 'the middle one', storyPoints: 5 })
      await createTicket('c')
      const { undoToken } = await deleteTicket(b.body.id)

      const restored = await restore([undoToken])

      expect(restored.status).toBe(200)
      expect(restored.body.tickets).toHaveLength(1)
      expect(restored.body.tickets[0]).toMatchObject({
        id: b.body.id,
        number: 2,
        title: 'b',
        description: 'the middle one',
        storyPoints: 5,
      })
      const row = await db.ticket.findUniqueOrThrow({ where: { id: b.body.id } })
      expect(row.number).toBe(2)
      expect(row.projectId).toBe(PROJECT_ID)
      expect(await storedNumbers()).toEqual([1, 2, 3])
    })

    it('does not spend a number on a restore', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      await createTicket('c')
      const { undoToken } = await deleteTicket(b.body.id)

      await restore([undoToken])
      const next = await createTicket('next')

      expect(next.body.number).toBe(4)
    })

    it('brings several tickets back under their original numbers and ids in one request', async () => {
      const created = []
      for (const title of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
        created.push((await createTicket(title)).body)
      }
      const deleted = created.slice(1, 7) // numbers 2..7
      const tokens = []
      for (const ticket of deleted) tokens.push((await deleteTicket(ticket.id)).undoToken)
      expect(await storedNumbers()).toEqual([1, 8])

      // In an order that is not the order of the numbers
      const request = [...deleted].reverse()
      const restored = await restore([...tokens].reverse())

      expect(restored.status).toBe(200)
      expect(restored.body.tickets.map((t: { id: string }) => t.id)).toEqual(
        request.map((t) => t.id),
      )
      expect(restored.body.tickets.map((t: { number: number }) => t.number)).toEqual(
        request.map((t) => t.number),
      )
      expect(await storedNumbers()).toEqual(range(1, 8))
      for (const ticket of deleted) {
        const row = await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })
        expect(row.number).toBe(ticket.number)
        expect(row.title).toBe(ticket.title)
      }
      expect(await counter()).toBe(9)
    })

    it('restores the highest-numbered ticket under its number', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      const { undoToken } = await deleteTicket(b.body.id)

      const restored = await restore([undoToken])

      expect(restored.status).toBe(200)
      expect(restored.body.tickets[0].number).toBe(2)
      expect((await createTicket('next')).body.number).toBe(3)
    })

    it('keeps the original creation time, creator and resolution', async () => {
      const done = await createTicket('done', {
        columnId: DONE_COLUMN_ID,
        resolution: 'Done',
      })
      const before = await db.ticket.findUniqueOrThrow({ where: { id: done.body.id } })
      const { undoToken } = await deleteTicket(done.body.id)

      const restored = await restore([undoToken])

      expect(restored.status).toBe(200)
      const row = await db.ticket.findUniqueOrThrow({ where: { id: done.body.id } })
      expect(row.createdAt).toEqual(before.createdAt)
      expect(row.resolvedAt).toEqual(before.resolvedAt)
      expect(row.resolution).toBe('Done')
      expect(row.creatorId).toBe(USER_ID)
    })

    it('restores a parent and its subtask together, whichever comes first in the request', async () => {
      const parent = await createTicket('parent', { type: 'story' })
      const child = await createTicket('child', { type: 'subtask', parentId: parent.body.id })
      const childToken = (await deleteTicket(child.body.id)).undoToken
      const parentToken = (await deleteTicket(parent.body.id)).undoToken

      const restored = await restore([childToken, parentToken])

      expect(restored.status).toBe(200)
      expect(restored.body.tickets.map((t: { number: number }) => t.number)).toEqual([2, 1])
      const row = await db.ticket.findUniqueOrThrow({ where: { id: child.body.id } })
      expect(row.parentId).toBe(parent.body.id)
    })

    it('refuses with a clear error, and renumbers nothing, when the number is in use', async () => {
      const a = await createTicket('a')
      const b = await createTicket('b')
      const { undoToken } = await deleteTicket(b.body.id)
      // Something took the number in the meantime (a restored backup, say)
      await db.ticket.create({
        data: {
          title: 'squatter',
          number: 2,
          order: 9,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
        },
      })

      const restored = await restore([undoToken])

      expect(restored.status).toBe(409)
      expect(restored.body.error).toContain('TPERM-2')
      expect(restored.body.error).toContain('in use')
      expect(await db.ticket.findUnique({ where: { id: b.body.id } })).toBeNull()
      expect(await storedNumbers()).toEqual([1, 2])
      expect(a.body.number).toBe(1)
    })

    it('restores none of the tickets when one of them conflicts', async () => {
      const created = []
      for (const title of ['a', 'b', 'c']) created.push((await createTicket(title)).body)
      const tokens = []
      for (const ticket of created) tokens.push((await deleteTicket(ticket.id)).undoToken)
      await db.ticket.create({
        data: {
          title: 'squatter',
          number: 3,
          order: 9,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
        },
      })

      const restored = await restore(tokens)

      expect(restored.status).toBe(409)
      expect(await storedNumbers()).toEqual([3])
    })

    it('restores a ticket once: the same request again changes nothing', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      const { undoToken } = await deleteTicket(b.body.id)
      expect((await restore([undoToken])).status).toBe(200)

      // The token is spent. The ticket it restored is still there, so this is
      // the same request sent twice, and it is answered as done (see
      // restore/__tests__/single-use.db.test.ts)
      const again = await restore([undoToken])

      expect(again.status).toBe(200)
      expect(again.body.alreadyRestored).toEqual([b.body.id])
      expect(again.body.tickets.map((t: { number: number }) => t.number)).toEqual([2])
      expect(await storedNumbers()).toEqual([1, 2])
    })

    it('refuses a spent token once the ticket is deleted again', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      const { undoToken } = await deleteTicket(b.body.id)
      expect((await restore([undoToken])).status).toBe(200)
      await deleteTicket(b.body.id)

      const again = await restore([undoToken])

      expect(again.status).toBe(410)
      expect(await storedNumbers()).toEqual([1])
    })
  })

  describe('POST /tickets/batch', () => {
    it('creates 50 tickets with consecutive numbers in request order', async () => {
      await createTicket('existing')

      const result = await batch(range(0, 50).map((i) => ({ title: `t${i}`, columnId: COLUMN_ID })))

      expect(result.status).toBe(201)
      expect(result.body.tickets.map((t: { title: string }) => t.title)).toEqual(
        range(0, 50).map((i) => `t${i}`),
      )
      expect(result.body.tickets.map((t: { number: number }) => t.number)).toEqual(range(2, 50))
      const rows = await db.ticket.findMany({
        where: { projectId: PROJECT_ID, number: { gte: 2 } },
        orderBy: { number: 'asc' },
        select: { title: true, number: true, order: true },
      })
      expect(rows.map((r) => r.title)).toEqual(range(0, 50).map((i) => `t${i}`))
      // Positions in the column follow request order too, after the existing ticket
      expect(rows.map((r) => r.order)).toEqual(range(1, 50))
      expect(await counter()).toBe(52)
    })

    it('creates none of the tickets when one of them is invalid', async () => {
      await createTicket('existing')
      const tickets: Array<Record<string, unknown>> = range(0, 50).map((i) => ({
        title: `t${i}`,
        columnId: COLUMN_ID,
      }))
      tickets[30].columnId = 'no-such-column'

      const result = await batch(tickets)

      expect(result.status).toBe(400)
      expect(result.body.error).toBe('Column not found or does not belong to project')
      expect(result.body.index).toBe(30)
      expect(await storedNumbers()).toEqual([1])
      expect(await counter()).toBe(2)
    })

    it('creates none of the tickets when the database rejects one of them', async () => {
      const result = await batch([
        { title: 'fine', columnId: COLUMN_ID },
        { title: 'bad label', columnId: COLUMN_ID, labelIds: ['no-such-label'] },
      ])

      expect(result.status).toBeGreaterThanOrEqual(400)
      expect(await storedNumbers()).toEqual([])
      expect(await counter()).toBe(1)
    })

    it('numbers the tickets of two batches sent at the same time without overlap', async () => {
      const [first, second] = await Promise.all([
        batch(range(0, 10).map((i) => ({ title: `a${i}`, columnId: COLUMN_ID }))),
        batch(range(0, 10).map((i) => ({ title: `b${i}`, columnId: COLUMN_ID }))),
      ])

      expect([first.status, second.status]).toEqual([201, 201])
      const firstNumbers = first.body.tickets.map((t: { number: number }) => t.number)
      const secondNumbers = second.body.tickets.map((t: { number: number }) => t.number)
      // Each batch gets one unbroken block
      expect(firstNumbers).toEqual(range(firstNumbers[0], 10))
      expect(secondNumbers).toEqual(range(secondNumbers[0], 10))
      expect(await storedNumbers()).toEqual(range(1, 20))
    })

    it('creates none of the tickets when one of them asks to be a restored ticket', async () => {
      await createTicket('a')
      const b = await createTicket('b')
      await createTicket('c')
      await deleteTicket(b.body.id)

      const result = await batch([
        { title: 'new 1', columnId: COLUMN_ID },
        { title: 'b', columnId: COLUMN_ID, restore: { id: b.body.id, number: 2 } },
        { title: 'new 2', columnId: COLUMN_ID },
      ])

      // Deleted tickets come back through POST /tickets/restore only
      expect(result.status).toBe(400)
      expect(result.body.index).toBe(1)
      expect(await storedNumbers()).toEqual([1, 3])
      expect(await counter()).toBe(4)
    })

    it('rejects an empty batch and a batch over the limit', async () => {
      const empty = await batch([])
      const tooMany = await batch(
        range(0, 501).map((i) => ({ title: `t${i}`, columnId: COLUMN_ID })),
      )

      expect(empty.status).toBe(400)
      expect(tooMany.status).toBe(400)
      expect(await storedNumbers()).toEqual([])
    })

    it('records who created each ticket, a "created" activity each, and sprint history', async () => {
      const sprint = await db.sprint.create({
        data: { name: 'Sprint 1', number: 1, projectId: PROJECT_ID, status: 'active' },
      })

      const result = await batch([
        { title: 'in sprint', columnId: COLUMN_ID, sprintId: sprint.id },
        { title: 'in backlog', columnId: COLUMN_ID },
      ])

      expect(result.status).toBe(201)
      const [inSprint, inBacklog] = result.body.tickets
      for (const ticket of [inSprint, inBacklog]) {
        expect(ticket.creatorId).toBe(USER_ID)
        expect(ticket._activity.activityIds).toHaveLength(1)
        const activities = await db.ticketActivity.findMany({ where: { ticketId: ticket.id } })
        expect(activities.map((a) => a.action)).toEqual(['created'])
        expect(activities[0].id).toBe(ticket._activity.activityIds[0])
        expect(activities[0].userId).toBe(USER_ID)
      }
      const history = await db.ticketSprintHistory.findMany({
        where: { ticketId: { in: [inSprint.id, inBacklog.id] } },
      })
      expect(history).toHaveLength(1)
      expect(history[0]).toMatchObject({
        ticketId: inSprint.id,
        sprintId: sprint.id,
        entryType: 'added',
      })
    })

    it('attributes tickets and their activity to the agent that made the request', async () => {
      const agent = await db.agent.create({
        data: { name: 'Robot', apiKeyHash: 'ticket-perm-test-key', ownerId: USER_ID },
      })
      mockUser.current = { id: USER_ID, name: 'Tester', agentId: agent.id, agentName: 'Robot' }

      const result = await batch([{ title: 'by agent', columnId: COLUMN_ID }])

      expect(result.status).toBe(201)
      const row = await db.ticket.findUniqueOrThrow({ where: { id: result.body.tickets[0].id } })
      expect(row.createdByAgentId).toBe(agent.id)
      expect(row.createdByAgentIdSnapshot).toBe(agent.id)
      expect(row.createdByAgentName).toBe('Robot')
      expect(row.createdByAgentOwnerName).toBe('Tester')
      const activity = await db.ticketActivity.findFirstOrThrow({ where: { ticketId: row.id } })
      expect(activity.agentId).toBe(agent.id)
    })

    it('announces every created ticket to other tabs, naming the tab that asked', async () => {
      const emit = vi.spyOn(projectEvents, 'emitTicketEvent')

      const result = await batch(
        [
          { title: 'one', columnId: COLUMN_ID },
          { title: 'two', columnId: COLUMN_ID },
        ],
        { 'X-Tab-Id': 'tab-7' },
      )

      const events = emit.mock.calls.map(([event]) => event)
      expect(events).toHaveLength(2)
      expect(events.map((e) => e.ticketId)).toEqual(
        result.body.tickets.map((t: { id: string }) => t.id),
      )
      for (const event of events) {
        expect(event).toMatchObject({
          type: 'ticket.created',
          projectId: PROJECT_ID,
          userId: USER_ID,
          tabId: 'tab-7',
        })
      }
    })

    it('announces nothing when the batch fails', async () => {
      const emit = vi.spyOn(projectEvents, 'emitTicketEvent')

      await batch([
        { title: 'one', columnId: COLUMN_ID },
        { title: 'two', columnId: 'no-such-column' },
      ])

      expect(emit).not.toHaveBeenCalled()
    })
  })
})
