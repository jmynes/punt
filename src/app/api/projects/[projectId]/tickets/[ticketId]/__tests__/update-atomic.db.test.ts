/**
 * PATCH /api/projects/[projectId]/tickets/[ticketId] writes all or nothing.
 *
 * One request can replace the watchers, change the sprint (with its history
 * rows), move the ticket and update its fields. All of it happens in one
 * transaction that takes the project's lock first, like every other writer of
 * a project's tickets: a request that is refused, or whose last write fails,
 * leaves no part of itself behind (PUNT-462).
 *
 * Real route handler and test database; only the session is replaced.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'update-atomic-test-project'
const PROJECT_KEY = 'UATOM'
const USER_A = 'update-atomic-test-user-a'
const USER_B = 'update-atomic-test-user-b'
const ROLE_ID = 'update-atomic-test-role'
const TODO = 'update-atomic-col-todo'
const DONE = 'update-atomic-col-done'
const SPRINT_NOW = 'update-atomic-sprint-now'
const SPRINT_NEXT = 'update-atomic-sprint-next'
const SPRINT_OLD = 'update-atomic-sprint-old'
const TICKET = 'update-atomic-ticket'
const OTHER = 'update-atomic-other'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'update-atomic-test-user-a', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('update-atomic-test-project'),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/ticket-mutations-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ticket-mutations-server')>()
  return { ...actual, validateLabelsInProject: vi.fn(actual.validateLabelsInProject) }
})

import { validateLabelsInProject } from '@/lib/ticket-mutations-server'
import { lockProject } from '@/lib/ticket-number'
import { PATCH } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

async function patch(body: Record<string, unknown>) {
  return PATCH(
    new Request('http://localhost/api', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: TICKET }) },
  )
}

/** Everything a request can change, as the database holds it. */
async function stored() {
  const ticket = await db.ticket.findUniqueOrThrow({
    where: { id: TICKET },
    select: { title: true, columnId: true, order: true, sprintId: true, resolution: true },
  })
  const watchers = await db.ticketWatcher.findMany({
    where: { ticketId: TICKET },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  })
  const history = await db.ticketSprintHistory.findMany({
    where: { ticketId: TICKET },
    select: { sprintId: true, exitStatus: true, removedAt: true },
    orderBy: { sprintId: 'asc' },
  })
  const other = await db.ticket.findUniqueOrThrow({ where: { id: OTHER }, select: { order: true } })
  return {
    ticket,
    watchers: watchers.map((w) => w.userId),
    history: history.map((h) => ({
      sprintId: h.sprintId,
      exitStatus: h.exitStatus,
      open: h.removedAt === null,
    })),
    otherOrder: other.order,
  }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: { in: [USER_A, USER_B] } } })
}

describe('PATCH ticket: one transaction for everything it writes', () => {
  beforeEach(async () => {
    await cleanup()
    vi.clearAllMocks()
    await db.user.createMany({
      data: [
        { id: USER_A, username: 'update-atomic-a', name: 'A', passwordHash: 'x' },
        { id: USER_B, username: 'update-atomic-b', name: 'B', passwordHash: 'x' },
      ],
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Atomic',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: TODO, name: 'To Do', order: 0 },
            { id: DONE, name: 'Done', order: 1 },
          ],
        },
        sprints: {
          create: [
            { id: SPRINT_NOW, name: 'Sprint 2', number: 2, status: 'active' },
            { id: SPRINT_NEXT, name: 'Sprint 3', number: 3, status: 'planning' },
            { id: SPRINT_OLD, name: 'Sprint 1', number: 1, status: 'completed' },
          ],
        },
        roles: { create: { id: ROLE_ID, name: 'Owner' } },
      },
    })
    await db.projectMember.createMany({
      data: [USER_A, USER_B].map((userId) => ({ userId, projectId: PROJECT_ID, roleId: ROLE_ID })),
    })
    await db.ticket.createMany({
      data: [
        {
          id: TICKET,
          number: 1,
          title: 'Original',
          order: 0,
          projectId: PROJECT_ID,
          columnId: TODO,
          sprintId: SPRINT_NOW,
          creatorId: USER_A,
        },
        { id: OTHER, number: 2, title: 'Other', order: 1, projectId: PROJECT_ID, columnId: DONE },
      ],
    })
    await db.ticketWatcher.create({ data: { ticketId: TICKET, userId: USER_A } })
    await db.ticketSprintHistory.create({ data: { ticketId: TICKET, sprintId: SPRINT_NOW } })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanup()
  })

  it('applies watchers, sprint history, the move and the fields together', async () => {
    const response = await patch({
      title: 'Changed',
      watcherIds: [USER_B],
      sprintId: SPRINT_NEXT,
      columnId: DONE,
    })

    expect(response.status).toBe(200)
    expect(await stored()).toEqual({
      ticket: {
        title: 'Changed',
        columnId: DONE,
        order: 1,
        sprintId: SPRINT_NEXT,
        resolution: 'Done',
      },
      watchers: [USER_B],
      history: [
        { sprintId: SPRINT_NEXT, exitStatus: null, open: true },
        { sprintId: SPRINT_NOW, exitStatus: 'removed', open: false },
      ],
      otherOrder: 0,
    })
  })

  it('changes nothing when the last write fails', async () => {
    const before = await stored()
    // The label passed validation and was deleted before the ticket was
    // written: the ticket update, the last write of the request, fails
    vi.mocked(validateLabelsInProject).mockResolvedValueOnce([])
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await patch({
      title: 'Changed',
      watcherIds: [USER_B],
      sprintId: SPRINT_NEXT,
      columnId: DONE,
      labelIds: ['update-atomic-label-deleted-meanwhile'],
    })

    expect(response.status).toBeGreaterThanOrEqual(400)
    // Not the watchers, not the sprint history, not the move, not the fields
    expect(await stored()).toEqual(before)
  })

  it('changes nothing when the failing request does not move the ticket', async () => {
    const before = await stored()
    vi.mocked(validateLabelsInProject).mockResolvedValueOnce([])
    vi.spyOn(console, 'error').mockImplementation(() => {})

    const response = await patch({
      watcherIds: [],
      sprintId: null,
      labelIds: ['update-atomic-label-deleted-meanwhile'],
    })

    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(await stored()).toEqual(before)
  })

  it('changes nothing when the request is refused', async () => {
    const before = await stored()

    // An unresolved ticket cannot join a completed sprint
    const response = await patch({ watcherIds: [USER_B], sprintId: SPRINT_OLD })

    expect(response.status).toBe(400)
    expect(await stored()).toEqual(before)
  })

  it('waits for the project lock before it writes anything', async () => {
    const before = await stored()
    let release = () => {}
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    let markLocked = () => {}
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve
    })
    // Another writer of this project's tickets holds the lock
    const holder = db.$transaction(
      async (tx) => {
        await lockProject(tx, PROJECT_ID)
        markLocked()
        await released
      },
      { timeout: 30_000 },
    )
    await locked

    let answered = false
    const request = patch({ watcherIds: [USER_B], sprintId: SPRINT_NEXT }).then((response) => {
      answered = true
      return response
    })
    await new Promise((resolve) => setTimeout(resolve, 750))
    const answeredWhileLocked = answered
    const storedWhileLocked = await stored()
    release()
    await holder

    expect(answeredWhileLocked).toBe(false)
    expect(storedWhileLocked).toEqual(before)
    expect((await request).status).toBe(200)
    expect((await stored()).watchers).toEqual([USER_B])
  })
})
