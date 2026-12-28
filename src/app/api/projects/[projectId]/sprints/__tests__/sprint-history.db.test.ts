/**
 * Integration tests for sprint history across complete / reopen, and for the
 * burndown scope of a completed sprint (real test database, auth mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { trackSprintChange } from '@/lib/ticket-mutations-server'

const PROJECT_ID = 'sprint-history-test-project'
const PROJECT_KEY = 'SHIST'
const USER_ID = 'sprint-history-test-user'
const SPRINT_ID = 'sprint-history-test-sprint'
const TODO = 'sprint-history-col-todo'
const DONE = 'sprint-history-col-done'
const DONE_TICKET = 'sprint-history-ticket-done'
const OPEN_TICKET = 'sprint-history-ticket-open'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'sprint-history-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('sprint-history-test-project'),
  requirePermission: vi.fn().mockResolvedValue(undefined),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))

import { GET as BURNDOWN } from '../[sprintId]/burndown/route'
import { POST as COMPLETE } from '../[sprintId]/complete/route'
import { POST as REOPEN } from '../[sprintId]/reopen/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const DAY = 86_400_000
const routeParams = { params: Promise.resolve({ projectId: PROJECT_KEY, sprintId: SPRINT_ID }) }

type CompleteAction = 'close_keep' | 'close_to_backlog' | 'close_to_next'

async function completeSprint(action: CompleteAction) {
  const response = await COMPLETE(
    new Request('http://localhost/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    }),
    routeParams,
  )
  return { status: response.status, body: await response.json() }
}

async function reopenSprint() {
  const response = await REOPEN(
    new Request('http://localhost/api', { method: 'POST' }),
    routeParams,
  )
  return { status: response.status, body: await response.json() }
}

async function burndown(unit: 'points' | 'tickets') {
  const response = await BURNDOWN(new Request(`http://localhost/api?unit=${unit}`), routeParams)
  const body = await response.json()
  return body.dataPoints as Array<{ scope: number; completed: number; remaining: number }>
}

/** History rows of the test sprint, keyed by ticket. */
async function history() {
  const rows = await db.ticketSprintHistory.findMany({
    where: { sprintId: SPRINT_ID },
    select: { ticketId: true, removedAt: true, exitStatus: true },
  })
  return Object.fromEntries(rows.map(({ ticketId, ...row }) => [ticketId, row]))
}

/**
 * An active sprint holding one finished ticket (3 points) and one unfinished
 * ticket (5 points), both in the sprint since it started.
 */
async function seedSprint(startDate: Date) {
  await db.user.create({
    data: { id: USER_ID, username: 'sprint-history-tester', name: 'Tester', passwordHash: 'x' },
  })
  await db.project.create({ data: { id: PROJECT_ID, name: 'History', key: PROJECT_KEY } })
  await db.column.createMany({
    data: [
      { id: TODO, name: 'To Do', order: 0, projectId: PROJECT_ID },
      { id: DONE, name: 'Done', order: 1, projectId: PROJECT_ID },
    ],
  })
  await db.sprint.create({
    data: {
      id: SPRINT_ID,
      name: 'Sprint 1',
      number: 1,
      status: 'active',
      projectId: PROJECT_ID,
      startDate,
      endDate: new Date(startDate.getTime() + 14 * DAY),
    },
  })
  await db.ticket.createMany({
    data: [
      {
        id: DONE_TICKET,
        number: 1,
        title: 'Finished',
        order: 0,
        storyPoints: 3,
        projectId: PROJECT_ID,
        columnId: DONE,
        sprintId: SPRINT_ID,
        resolution: 'Done',
        resolvedAt: new Date(),
        createdAt: startDate,
      },
      {
        id: OPEN_TICKET,
        number: 2,
        title: 'Unfinished',
        order: 0,
        storyPoints: 5,
        projectId: PROJECT_ID,
        columnId: TODO,
        sprintId: SPRINT_ID,
        createdAt: startDate,
      },
    ],
  })
  await db.ticketSprintHistory.createMany({
    data: [DONE_TICKET, OPEN_TICKET].map((ticketId) => ({
      ticketId,
      sprintId: SPRINT_ID,
      entryType: 'added' as const,
      addedAt: startDate,
    })),
  })
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('sprint history', () => {
  beforeEach(cleanup)
  afterEach(cleanup)

  describe('burndown of a sprint completed on its start day', () => {
    it.each<CompleteAction>(['close_keep', 'close_to_backlog', 'close_to_next'])(
      'keeps the tickets in scope after %s',
      async (action) => {
        await seedSprint(new Date(Date.now() - 1000))

        expect((await completeSprint(action)).status).toBe(200)

        const points = await burndown('points')
        expect(points[0]).toMatchObject({ scope: 8, completed: 3, remaining: 5 })
        const tickets = await burndown('tickets')
        expect(tickets[0]).toMatchObject({ scope: 2, completed: 1, remaining: 1 })
      },
    )
  })

  describe('burndown scope changes', () => {
    it('still drops a ticket that was removed before the sprint was completed', async () => {
      await seedSprint(new Date(Date.now() - 3 * DAY))
      // The unfinished ticket was taken out of the sprint yesterday
      await db.ticket.update({ where: { id: OPEN_TICKET }, data: { sprintId: null } })
      await db.ticketSprintHistory.updateMany({
        where: { ticketId: OPEN_TICKET, sprintId: SPRINT_ID },
        data: { exitStatus: 'removed', removedAt: new Date(Date.now() - DAY) },
      })

      await completeSprint('close_keep')

      const points = await burndown('points')
      expect(points[0].scope).toBe(8)
      // Day 4 of the sprint is today: only the finished ticket is left in scope
      expect(points[3]).toMatchObject({ scope: 3, completed: 3, remaining: 0 })
    })
  })

  describe('reopening a completed sprint', () => {
    it('reopens the history of every ticket that is still in the sprint', async () => {
      await seedSprint(new Date(Date.now() - 1000))
      await completeSprint('close_keep')
      expect((await history())[DONE_TICKET].exitStatus).toBe('completed')

      expect((await reopenSprint()).status).toBe(200)

      expect(await history()).toEqual({
        [DONE_TICKET]: { removedAt: null, exitStatus: null },
        [OPEN_TICKET]: { removedAt: null, exitStatus: null },
      })
    })

    it('leaves the history closed for tickets that left the sprint', async () => {
      await seedSprint(new Date(Date.now() - 1000))
      await completeSprint('close_to_backlog')

      await reopenSprint()

      const rows = await history()
      expect(rows[DONE_TICKET]).toEqual({ removedAt: null, exitStatus: null })
      expect(rows[OPEN_TICKET].exitStatus).toBe('removed')
      expect(rows[OPEN_TICKET].removedAt).not.toBeNull()
    })

    it('reopens the history of a ticket that is moved back into the sprint', async () => {
      await seedSprint(new Date(Date.now() - 1000))
      await completeSprint('close_to_backlog')
      await reopenSprint()

      // What the ticket PATCH route does when the sprint is set again
      await db.ticket.update({ where: { id: OPEN_TICKET }, data: { sprintId: SPRINT_ID } })
      await trackSprintChange(OPEN_TICKET, null, SPRINT_ID)

      expect((await history())[OPEN_TICKET]).toEqual({ removedAt: null, exitStatus: null })
    })

    it('shows the reopened sprint with its full scope in the burndown', async () => {
      await seedSprint(new Date(Date.now() - 1000))
      await completeSprint('close_keep')

      await reopenSprint()

      const points = await burndown('points')
      expect(points[0]).toMatchObject({ scope: 8, completed: 3, remaining: 5 })
    })
  })
})
