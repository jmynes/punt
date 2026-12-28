/**
 * The batch create endpoint must apply exactly the rules of the single-create
 * endpoint: the same permission checks and the same validation, with the same
 * answers. Each case here sends one payload to both and compares them
 * (real test database and real permission helpers; only the session is mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'ticket-parity-test-project'
const PROJECT_KEY = 'TPAR'
const OTHER_PROJECT_ID = 'ticket-parity-test-other'
const COLUMN_ID = 'ticket-parity-test-column'
const DONE_COLUMN_ID = 'ticket-parity-test-done'
const OTHER_COLUMN_ID = 'ticket-parity-test-other-column'
const MEMBER_ID = 'ticket-parity-test-member'
const VIEWER_ID = 'ticket-parity-test-viewer'
const OUTSIDER_ID = 'ticket-parity-test-outsider'
const ADMIN_ID = 'ticket-parity-test-admin'
const USER_IDS = [MEMBER_ID, VIEWER_ID, OUTSIDER_ID, ADMIN_ID]

const { session } = vi.hoisted(() => ({
  session: { user: null as Record<string, unknown> | null },
}))

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return session.user
    }),
  }
})

import { POST as BATCH } from '../batch/route'
import { POST as CREATE } from '../route'

function jsonRequest(body: unknown) {
  return new Request('http://localhost/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function single(payload: unknown, projectKey = PROJECT_KEY) {
  const response = await CREATE(jsonRequest(payload), {
    params: Promise.resolve({ projectId: projectKey }),
  })
  return { status: response.status, body: await response.json() }
}

async function batch(payloads: unknown[], projectKey = PROJECT_KEY) {
  const response = await BATCH(jsonRequest({ tickets: payloads }), {
    params: Promise.resolve({ projectId: projectKey }),
  })
  return { status: response.status, body: await response.json() }
}

function signIn(userId: string | null) {
  session.user = userId ? { id: userId, name: userId, isActive: true } : null
}

async function ticketCount() {
  return db.ticket.count({ where: { projectId: PROJECT_ID } })
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT_ID, OTHER_PROJECT_ID] } } })
  await db.user.deleteMany({ where: { id: { in: USER_IDS } } })
}

describe('batch create applies the single-create rules', { timeout: 120_000 }, () => {
  let labelId: string
  let completedSprintId: string
  let storyId: string
  let subtaskId: string
  let foreignTicketId: string
  let foreignLabelId: string
  let foreignSprintId: string

  beforeEach(async () => {
    await cleanup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const id of USER_IDS) {
      await db.user.create({
        data: {
          id,
          username: id,
          name: id,
          passwordHash: 'x',
          isSystemAdmin: id === ADMIN_ID,
        },
      })
    }
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Parity',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: COLUMN_ID, name: 'To Do', order: 0 },
            { id: DONE_COLUMN_ID, name: 'Done', order: 1 },
          ],
        },
      },
    })
    await db.project.create({
      data: {
        id: OTHER_PROJECT_ID,
        name: 'Other',
        key: 'TPARO',
        columns: { create: { id: OTHER_COLUMN_ID, name: 'To Do', order: 0 } },
      },
    })
    const memberRole = await db.role.create({
      data: { name: 'Member', permissions: ['tickets.create'], projectId: PROJECT_ID },
    })
    const viewerRole = await db.role.create({
      data: { name: 'Viewer', permissions: [], projectId: PROJECT_ID },
    })
    await db.projectMember.create({
      data: { userId: MEMBER_ID, projectId: PROJECT_ID, roleId: memberRole.id },
    })
    await db.projectMember.create({
      data: { userId: VIEWER_ID, projectId: PROJECT_ID, roleId: viewerRole.id },
    })
    labelId = (
      await db.label.create({ data: { name: 'bug', color: '#ff0000', projectId: PROJECT_ID } })
    ).id
    completedSprintId = (
      await db.sprint.create({
        data: { name: 'Sprint 1', number: 1, projectId: PROJECT_ID, status: 'completed' },
      })
    ).id
    storyId = (
      await db.ticket.create({
        data: {
          title: 'story',
          type: 'story',
          number: 1,
          order: 0,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
        },
      })
    ).id
    subtaskId = (
      await db.ticket.create({
        data: {
          title: 'subtask',
          type: 'subtask',
          number: 2,
          order: 1,
          projectId: PROJECT_ID,
          columnId: COLUMN_ID,
          parentId: storyId,
        },
      })
    ).id
    foreignTicketId = (
      await db.ticket.create({
        data: {
          title: 'foreign',
          number: 1,
          order: 0,
          projectId: OTHER_PROJECT_ID,
          columnId: OTHER_COLUMN_ID,
        },
      })
    ).id
    foreignLabelId = (
      await db.label.create({
        data: { name: 'theirs', color: '#00ff00', projectId: OTHER_PROJECT_ID },
      })
    ).id
    foreignSprintId = (
      await db.sprint.create({
        data: { name: 'Sprint 1', number: 1, projectId: OTHER_PROJECT_ID, status: 'active' },
      })
    ).id
    signIn(MEMBER_ID)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await cleanup()
  })

  describe('permissions', () => {
    it.each([
      ['a signed-out request', null, 401],
      ['a user who is not a project member', OUTSIDER_ID, 403],
      ['a member whose role cannot create tickets', VIEWER_ID, 403],
    ])('refuses %s the same way', async (_name, userId, status) => {
      signIn(userId)
      const payload = { title: 'x', columnId: COLUMN_ID }
      const before = await ticketCount()

      const one = await single(payload)
      const many = await batch([payload])

      expect(one.status).toBe(status)
      expect(many.status).toBe(one.status)
      expect(many.body.error).toBe(one.body.error)
      expect(await ticketCount()).toBe(before)
    })

    it.each([
      ['a member whose role can create tickets', MEMBER_ID],
      ['a system admin who is not a member', ADMIN_ID],
    ])('lets %s create through both', async (_name, userId) => {
      signIn(userId)
      const payload = { title: 'x', columnId: COLUMN_ID }

      const one = await single(payload)
      const many = await batch([payload])

      expect(one.status).toBe(201)
      expect(many.status).toBe(201)
      expect(many.body.tickets[0].creatorId).toBe(one.body.creatorId)
    })

    it('answers the same for a project that does not exist', async () => {
      const payload = { title: 'x', columnId: COLUMN_ID }

      const one = await single(payload, 'NOPE')
      const many = await batch([payload], 'NOPE')

      expect(many.status).toBe(one.status)
      expect(many.body.error).toBe(one.body.error)
    })
  })

  describe('validation', () => {
    const invalidPayloads: Array<[string, () => Record<string, unknown>]> = [
      ['a missing title', () => ({ columnId: COLUMN_ID })],
      ['an empty title', () => ({ title: '', columnId: COLUMN_ID })],
      ['a missing column', () => ({ title: 'x' })],
      ['an unknown type', () => ({ title: 'x', columnId: COLUMN_ID, type: 'saga' })],
      ['an unknown priority', () => ({ title: 'x', columnId: COLUMN_ID, priority: 'urgent' })],
      ['an unknown resolution', () => ({ title: 'x', columnId: COLUMN_ID, resolution: 'Meh' })],
      ['a column that does not exist', () => ({ title: 'x', columnId: 'no-such-column' })],
      ['a column of another project', () => ({ title: 'x', columnId: OTHER_COLUMN_ID })],
      [
        'a reporter who is not a member',
        () => ({ title: 'x', columnId: COLUMN_ID, reporterId: OUTSIDER_ID }),
      ],
      [
        'an assignee who is not a member',
        () => ({ title: 'x', columnId: COLUMN_ID, assigneeId: OUTSIDER_ID }),
      ],
      [
        'a watcher who is not a member',
        () => ({ title: 'x', columnId: COLUMN_ID, watcherIds: [MEMBER_ID, OUTSIDER_ID] }),
      ],
      [
        'a parent that does not exist',
        () => ({ title: 'x', columnId: COLUMN_ID, parentId: 'no-such-ticket' }),
      ],
      [
        'a parent in another project',
        () => ({ title: 'x', columnId: COLUMN_ID, parentId: foreignTicketId }),
      ],
      [
        'a parent that is itself a subtask',
        () => ({ title: 'x', columnId: COLUMN_ID, type: 'subtask', parentId: subtaskId }),
      ],
      [
        'an unresolved ticket in a completed sprint',
        () => ({ title: 'x', columnId: COLUMN_ID, sprintId: completedSprintId }),
      ],
      [
        'a sprint that does not exist',
        () => ({ title: 'x', columnId: COLUMN_ID, sprintId: 'no-such-sprint' }),
      ],
      [
        'a label that does not exist',
        () => ({ title: 'x', columnId: COLUMN_ID, labelIds: ['no-such-label'] }),
      ],
      [
        'a sprint of another project',
        () => ({ title: 'x', columnId: COLUMN_ID, sprintId: foreignSprintId }),
      ],
      [
        'a label of another project',
        () => ({ title: 'x', columnId: COLUMN_ID, labelIds: [labelId, foreignLabelId] }),
      ],
    ]

    it.each(invalidPayloads)('rejects %s the same way', async (_name, build) => {
      const payload = build()
      const before = await ticketCount()

      const one = await single(payload)
      const many = await batch([payload])

      expect(one.status).toBeGreaterThanOrEqual(400)
      expect(many.status).toBe(one.status)
      expect(many.body.error).toBe(one.body.error)
      expect(await ticketCount()).toBe(before)
    })

    it.each([
      [
        'sprint',
        () => ({ sprintId: foreignSprintId }),
        'Sprint not found or does not belong to project',
      ],
      [
        'label',
        () => ({ labelIds: [foreignLabelId] }),
        'Label not found or does not belong to project',
      ],
    ])("refuses another project's %s with 400 in both routes", async (_name, build, message) => {
      const payload = { title: 'x', columnId: COLUMN_ID, ...build() }

      const one = await single(payload)
      const many = await batch([{ title: 'valid', columnId: COLUMN_ID }, payload])

      expect(one.status).toBe(400)
      expect(one.body.error).toBe(message)
      expect(many.status).toBe(400)
      expect(many.body).toEqual({ error: message, index: 1 })
    })

    it.each(invalidPayloads)(
      'creates nothing when a batch of valid tickets also has %s',
      async (_name, build) => {
        const before = await ticketCount()

        const many = await batch([
          { title: 'valid 1', columnId: COLUMN_ID },
          build(),
          { title: 'valid 2', columnId: COLUMN_ID },
        ])

        expect(many.status).toBeGreaterThanOrEqual(400)
        expect(await ticketCount()).toBe(before)
      },
    )

    const validPayloads: Array<[string, () => Record<string, unknown>]> = [
      ['a bare ticket', () => ({ title: 'x', columnId: COLUMN_ID })],
      [
        'a ticket with every optional field',
        () => ({
          title: 'x',
          description: 'body',
          type: 'bug',
          priority: 'high',
          columnId: COLUMN_ID,
          assigneeId: VIEWER_ID,
          reporterId: VIEWER_ID,
          storyPoints: 3,
          estimate: '2h',
          startDate: '2026-01-05T00:00:00.000Z',
          dueDate: '2026-01-09T00:00:00.000Z',
          environment: 'Production',
          affectedVersion: '1.0',
          fixVersion: '1.1',
          labelIds: [labelId],
          watcherIds: [MEMBER_ID, VIEWER_ID],
        }),
      ],
      [
        'a subtask of a story',
        () => ({ title: 'x', columnId: COLUMN_ID, type: 'subtask', parentId: storyId }),
      ],
      [
        'a resolved ticket in a completed sprint',
        () => ({
          title: 'x',
          columnId: DONE_COLUMN_ID,
          resolution: 'Done',
          sprintId: completedSprintId,
        }),
      ],
    ]

    it.each(validPayloads)('stores %s the same way', async (_name, build) => {
      const one = await single(build())
      const many = await batch([build()])

      expect(one.status).toBe(201)
      expect(many.status).toBe(201)

      const select = {
        title: true,
        description: true,
        type: true,
        priority: true,
        columnId: true,
        assigneeId: true,
        creatorId: true,
        sprintId: true,
        parentId: true,
        storyPoints: true,
        estimate: true,
        startDate: true,
        dueDate: true,
        resolution: true,
        environment: true,
        affectedVersion: true,
        fixVersion: true,
        createdByAgentId: true,
        labels: { select: { id: true } },
        watchers: { select: { userId: true }, orderBy: { userId: 'asc' as const } },
        sprintHistory: { select: { sprintId: true, entryType: true } },
        activities: { select: { action: true, userId: true } },
      }
      const fromSingle = await db.ticket.findUniqueOrThrow({ where: { id: one.body.id }, select })
      const fromBatch = await db.ticket.findUniqueOrThrow({
        where: { id: many.body.tickets[0].id },
        select,
      })
      expect(fromBatch).toEqual(fromSingle)
      expect(Boolean(fromBatch.resolution)).toBe(
        Boolean(
          (await db.ticket.findUniqueOrThrow({ where: { id: many.body.tickets[0].id } }))
            .resolvedAt,
        ),
      )
      // The batch answers with the same ticket shape, one after the other
      expect(Object.keys(many.body.tickets[0]).sort()).toEqual(Object.keys(one.body).sort())
      expect(many.body.tickets[0].number).toBe(one.body.number + 1)
    })
  })
})
