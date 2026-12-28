/**
 * One ticket update for every server-side writer (real test database, the real
 * route handlers and the real chat tool; only the session and the request
 * headers are mocked).
 *
 * `updateTicket` (`src/lib/ticket-update.ts`) is what
 * `PATCH /api/projects/<key>/tickets/<id>` does. The chat assistant's
 * `update_ticket` tool, the git hook and the GitHub webhook make the same
 * change through the same function, so the same change must leave the same
 * rows whichever way it came in: the ticket, its activity timeline, its sprint history, the activity on
 * the tickets it blocks, and the event the open boards receive.
 *
 * Every test makes one change twice, on two tickets that start out identical:
 * the first through the ticket route, the second through the other writer.
 */

import { createHash, createHmac } from 'node:crypto'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { projectEvents, type TicketEvent } from '@/lib/events'

const session = vi.hoisted(() => ({ user: null as FixtureUser | null, apiKey: '' }))

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers(session.apiKey ? { 'X-API-Key': session.apiKey } : {})),
}))
vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import { POST as GIT_HOOK } from '@/app/api/integrations/git-hook/route'
import { PATCH } from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import { POST as GITHUB_WEBHOOK } from '@/app/api/webhooks/github/route'
import { executeTool } from '@/lib/chat/executor'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('tupd', 'TUPD')
const { bob, mallory, projectId, key: KEY, todoColumnId: TODO, doneColumnId: DONE } = fixture
const IN_PROGRESS = 'tupd-col-progress'
const SPRINT_ACTIVE = 'tupd-sprint-active'
const SPRINT_NEXT = 'tupd-sprint-next'
const SPRINT_COMPLETED = 'tupd-sprint-completed'

const apiKeyOf = (user: FixtureUser) => `mcp_${createHash('sha256').update(user.id).digest('hex')}`

/** The two tickets a test changes: `a` through the route, `b` through the other writer. */
let a: string
let b: string
let nextNumber = 1

/** Two tickets that differ in nothing but their id, number, rank and title. */
async function twins(extra: Partial<Prisma.TicketUncheckedCreateInput> = {}) {
  const first = nextNumber++
  const second = nextNumber++
  a = await fixture.ticket(`a${first}`, first, mallory, extra)
  b = await fixture.ticket(`b${second}`, second, mallory, extra)
  if (extra.sprintId) {
    await db.ticketSprintHistory.createMany({
      data: [a, b].map((ticketId) => ({
        ticketId,
        sprintId: extra.sprintId as string,
        entryType: 'added' as const,
      })),
    })
  }
}

const keyOf = async (ticketId: string) =>
  `${KEY}-${(await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })).number}`

async function patch(ticketId: string, body: unknown) {
  session.user = bob
  const response = await PATCH(jsonRequest(body, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

async function chat(ticketId: string, input: Record<string, unknown>) {
  return executeTool('update_ticket', { key: await keyOf(ticketId), ...input }, bob.id)
}

async function commit(ticketId: string, verb: string) {
  session.apiKey = apiKeyOf(bob)
  const response = await GIT_HOOK(
    jsonRequest({ commits: [{ message: `${verb} ${await keyOf(ticketId)}`, sha: 'abc1234def' }] }),
  )
  const body = await response.json()
  return { status: response.status, update: body.updates[0] as Record<string, unknown> }
}

const WEBHOOK_SECRET = 'whsec_tupd_0123456789abcdef0123456789'
const REPOSITORY = 'tupd/repository'

/** GitHub delivers a push with one commit that names the ticket. */
async function push(ticketId: string, verb: string) {
  const body = JSON.stringify({
    ref: 'refs/heads/main',
    repository: { full_name: REPOSITORY, html_url: `https://github.com/${REPOSITORY}` },
    commits: [{ id: 'abcdef1234567', message: `${verb} ${await keyOf(ticketId)}` }],
  })
  const response = await GITHUB_WEBHOOK(
    new Request('http://localhost/api/webhooks/github', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'push',
        'X-Hub-Signature-256': `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`,
      },
      body,
    }),
  )
  const answer = await response.json()
  return { status: response.status, update: answer.updates?.[0] as Record<string, unknown> }
}

/** Everything an update can change on the ticket itself. */
async function ticketRow(ticketId: string) {
  const row = await db.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    include: { labels: { select: { id: true } }, watchers: { select: { userId: true } } },
  })
  return {
    columnId: row.columnId,
    type: row.type,
    priority: row.priority,
    resolution: row.resolution,
    resolved: row.resolvedAt !== null,
    assigneeId: row.assigneeId,
    sprintId: row.sprintId,
    storyPoints: row.storyPoints,
    labels: row.labels.map((label) => label.id).sort(),
  }
}

/** The ticket's activity timeline, without what names the ticket or the moment. */
async function activityRows(ticketId: string) {
  const rows = await db.ticketActivity.findMany({
    where: { ticketId },
    orderBy: [{ action: 'asc' }, { field: 'asc' }],
  })
  return rows.map((row) => ({
    action: row.action,
    field: row.field,
    oldValue: row.oldValue,
    newValue: row.newValue,
    userId: row.userId,
    agentId: row.agentId,
    grouped: row.groupId !== null,
  }))
}

async function sprintHistoryRows(ticketId: string) {
  const rows = await db.ticketSprintHistory.findMany({
    where: { ticketId },
    orderBy: { sprintId: 'asc' },
  })
  return rows.map((row) => ({
    sprintId: row.sprintId,
    entryType: row.entryType,
    exitStatus: row.exitStatus,
    removed: row.removedAt !== null,
  }))
}

/** What a board that has the project open would receive. */
let events: TicketEvent[] = []
let stopListening = () => {}

const eventsFor = (ticketId: string) =>
  events
    .filter((event) => event.ticketId === ticketId)
    .map((event) => ({ type: event.type, projectId: event.projectId, userId: event.userId }))

/**
 * The two tickets ended up the same, and so did everything written about them.
 *
 * @param by who changed ticket `b`. A push that GitHub delivers has no user of
 *   this application behind it: the same rows and the same event, in nobody's
 *   name.
 */
async function expectSameOutcome(by: 'the same user' | 'nobody' = 'the same user') {
  const author = <T extends { userId?: string | null }>(row: T): T =>
    by === 'nobody' ? { ...row, userId: row.userId === undefined ? undefined : null } : row
  expect(await ticketRow(b)).toEqual(await ticketRow(a))
  expect(await activityRows(b)).toEqual((await activityRows(a)).map(author))
  expect(await sprintHistoryRows(b)).toEqual(await sprintHistoryRows(a))
  expect(eventsFor(b)).toEqual(
    eventsFor(a).map((event) => (by === 'nobody' ? { ...event, userId: undefined } : event)),
  )
}

beforeEach(async () => {
  await fixture.seed()
  nextNumber = 1
  await db.user.update({
    where: { id: bob.id },
    data: { mcpApiKey: createHash('sha256').update(apiKeyOf(bob)).digest('hex') },
  })
  await db.column.create({
    data: { id: IN_PROGRESS, name: 'In Progress', order: 2, projectId },
  })
  await db.sprint.createMany({
    data: [
      { id: SPRINT_ACTIVE, name: 'Sprint 1', number: 1, projectId, status: 'active' },
      { id: SPRINT_NEXT, name: 'Sprint 2', number: 2, projectId, status: 'planning' },
      { id: SPRINT_COMPLETED, name: 'Sprint 0', number: 3, projectId, status: 'completed' },
    ],
  })
  session.user = bob
  session.apiKey = ''
  events = []
  stopListening = projectEvents.subscribeToProject(projectId, (event) => {
    events.push(event as TicketEvent)
  })
})

afterEach(() => {
  stopListening()
})

afterAll(async () => {
  await fixture.cleanup()
})

describe('the chat tool changes a ticket the way PATCH tickets/<id> does', () => {
  it('"move it to Done": the ticket is resolved, and both changes are logged', async () => {
    await twins()

    expect((await patch(a, { columnId: DONE })).status).toBe(200)
    expect(await chat(b, { column: 'Done' })).toEqual({
      success: true,
      result: `Updated ${await keyOf(b)}: status → Done, resolution → Done`,
    })

    // What the route did, spelled out once
    expect(await ticketRow(a)).toMatchObject({ columnId: DONE, resolution: 'Done', resolved: true })
    expect((await activityRows(a)).map((row) => [row.action, row.field, row.grouped])).toEqual([
      ['moved', 'status', true],
      ['resolution_changed', 'resolution', true],
    ])
    expect(eventsFor(a)).toEqual([{ type: 'ticket.moved', projectId, userId: bob.id }])
    await expectSameOutcome()
  })

  it('a resolution set on a ticket outside Done moves it there', async () => {
    await twins()

    expect((await patch(a, { resolution: "Won't Fix" })).status).toBe(200)
    expect((await chat(b, { resolution: "Won't Fix" })).success).toBe(true)

    expect(await ticketRow(a)).toMatchObject({
      columnId: DONE,
      resolution: "Won't Fix",
      resolved: true,
    })
    await expectSameOutcome()
  })

  it('a move out of Done clears the resolution', async () => {
    await twins({ columnId: DONE, resolution: 'Done', resolvedAt: new Date('2026-01-01') })

    expect((await patch(a, { columnId: TODO })).status).toBe(200)
    expect((await chat(b, { column: 'To Do' })).success).toBe(true)

    expect(await ticketRow(a)).toMatchObject({ columnId: TODO, resolution: null, resolved: false })
    await expectSameOutcome()
  })

  it('keeps the moment a ticket was resolved when its resolution is named again', async () => {
    const resolvedAt = new Date('2026-01-01T10:00:00.000Z')
    await twins({ columnId: DONE, resolution: 'Done', resolvedAt })

    expect((await patch(a, { resolution: 'Done', priority: 'high' })).status).toBe(200)
    expect((await chat(b, { resolution: 'Done', priority: 'high' })).success).toBe(true)

    for (const ticketId of [a, b]) {
      const row = await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })
      expect(row.priority).toBe('high')
      expect(row.resolvedAt).toEqual(resolvedAt)
    }
    await expectSameOutcome()
  })

  it('a change of sprint closes the entry of the sprint it leaves and opens the new one', async () => {
    await twins({ sprintId: SPRINT_ACTIVE })

    expect((await patch(a, { sprintId: SPRINT_NEXT })).status).toBe(200)
    expect((await chat(b, { sprint: 'Sprint 2' })).success).toBe(true)

    expect(await sprintHistoryRows(a)).toEqual([
      { sprintId: SPRINT_ACTIVE, entryType: 'added', exitStatus: 'removed', removed: true },
      { sprintId: SPRINT_NEXT, entryType: 'added', exitStatus: null, removed: false },
    ])
    expect(eventsFor(a)).toEqual([{ type: 'ticket.sprint_changed', projectId, userId: bob.id }])
    await expectSameOutcome()
  })

  it('refuses to put an unresolved ticket into a completed sprint, and writes nothing', async () => {
    await twins()

    const refused = await patch(a, { sprintId: SPRINT_COMPLETED })
    const tool = await chat(b, { sprint: 'Sprint 0' })

    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatch(/^Cannot assign an unresolved ticket to a completed sprint/)
    expect(tool).toEqual({ success: false, result: refused.body.error })
    expect(await ticketRow(a)).toMatchObject({ sprintId: null })
    expect(await activityRows(a)).toEqual([])
    expect(events).toEqual([])
    await expectSameOutcome()
  })

  it('refuses to reopen a ticket that is in a completed sprint', async () => {
    await twins({
      columnId: DONE,
      resolution: 'Done',
      resolvedAt: new Date('2026-01-01'),
      sprintId: SPRINT_COMPLETED,
    })

    const refused = await patch(a, { columnId: TODO })
    const tool = await chat(b, { column: 'To Do' })

    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatch(/^Cannot clear the resolution of a ticket in a completed/)
    expect(tool).toEqual({ success: false, result: refused.body.error })
    expect(await ticketRow(a)).toMatchObject({ columnId: DONE, resolution: 'Done' })
    expect(events).toEqual([])
    await expectSameOutcome()
  })

  it('tells the tickets it was blocking that their blocker is resolved', async () => {
    await twins()
    const blockedByA = await fixture.ticket('blocked-a', 50, mallory)
    const blockedByB = await fixture.ticket('blocked-b', 51, mallory)
    await db.ticketLink.createMany({
      data: [
        { fromTicketId: a, toTicketId: blockedByA, linkType: 'blocks' },
        { fromTicketId: b, toTicketId: blockedByB, linkType: 'blocks' },
      ],
    })

    expect((await patch(a, { columnId: DONE })).status).toBe(200)
    expect((await chat(b, { column: 'Done' })).success).toBe(true)

    // These entries are written after the answer: wait for them
    const blockerEntries = async (ticketId: string) =>
      (await activityRows(ticketId)).map((row) => [row.action, row.field, row.userId])
    await vi.waitFor(
      async () => {
        expect(await blockerEntries(blockedByA)).toEqual([
          ['blocker_resolved', 'blocker', bob.id],
          ['unblocked', 'blocker', bob.id],
        ])
      },
      { timeout: 10_000, interval: 100 },
    )
    await vi.waitFor(
      async () => {
        expect(await blockerEntries(blockedByB)).toEqual(await blockerEntries(blockedByA))
      },
      { timeout: 10_000, interval: 100 },
    )
  })

  it('an edit of several fields by name: assignee, labels, points and type', async () => {
    await twins()
    const label = await db.label.create({
      data: { id: 'tupd-label-bug', name: 'Bug', color: '#ff0000', projectId },
    })

    const viaRoute = await patch(a, {
      assigneeId: mallory.id,
      labelIds: [label.id],
      storyPoints: 5,
      type: 'bug',
    })
    const viaTool = await chat(b, {
      assignee: 'mallory',
      labels: ['bug'],
      storyPoints: 5,
      type: 'bug',
    })

    expect(viaRoute.status).toBe(200)
    expect(viaTool.success).toBe(true)
    expect(await ticketRow(a)).toMatchObject({
      assigneeId: mallory.id,
      labels: [label.id],
      storyPoints: 5,
      type: 'bug',
    })
    expect(eventsFor(a)).toEqual([{ type: 'ticket.updated', projectId, userId: bob.id }])
    await expectSameOutcome()
  })
})

describe('the git hook changes a ticket the way PATCH tickets/<id> does', () => {
  it('"fixes KEY-n" is a move to Done: resolved, logged and announced', async () => {
    await twins()

    expect((await patch(a, { columnId: DONE })).status).toBe(200)
    expect((await commit(b, 'fixes')).update).toMatchObject({ action: 'close', success: true })

    expect(await ticketRow(b)).toMatchObject({ columnId: DONE, resolution: 'Done', resolved: true })
    expect((await activityRows(b)).map((row) => [row.action, row.userId])).toEqual([
      ['moved', bob.id],
      ['resolution_changed', bob.id],
    ])
    await expectSameOutcome()
  })

  it('"wip KEY-n" is a move to In Progress', async () => {
    await twins({ sprintId: SPRINT_ACTIVE })

    expect((await patch(a, { columnId: IN_PROGRESS })).status).toBe(200)
    expect((await commit(b, 'wip')).update).toMatchObject({ action: 'in_progress', success: true })

    expect(await ticketRow(b)).toMatchObject({ columnId: IN_PROGRESS, resolution: null })
    expect((await activityRows(b)).map((row) => row.action)).toEqual(['moved'])
    await expectSameOutcome()
  })
})

describe('the GitHub webhook changes a ticket the way PATCH tickets/<id> does', () => {
  beforeEach(async () => {
    await db.project.update({
      where: { id: projectId },
      data: {
        repositoryUrl: `https://github.com/${REPOSITORY}`,
        webhookSecret: WEBHOOK_SECRET,
      },
    })
  })

  it('"fixes KEY-n" in a pushed commit is a move to Done: resolved, logged and announced', async () => {
    await twins({ sprintId: SPRINT_ACTIVE })

    expect((await patch(a, { columnId: DONE })).status).toBe(200)
    expect(await push(b, 'fixes')).toMatchObject({
      status: 200,
      update: { action: 'close', success: true },
    })

    expect(await ticketRow(b)).toMatchObject({ columnId: DONE, resolution: 'Done', resolved: true })
    // Nobody of this application made the change: the timeline says "System"
    expect((await activityRows(b)).map((row) => [row.action, row.userId])).toEqual([
      ['moved', null],
      ['resolution_changed', null],
    ])
    await expectSameOutcome('nobody')
  })

  it('"wip KEY-n" in a pushed commit is a move to In Progress', async () => {
    await twins()

    expect((await patch(a, { columnId: IN_PROGRESS })).status).toBe(200)
    expect(await push(b, 'wip')).toMatchObject({
      status: 200,
      update: { action: 'in_progress', success: true },
    })

    expect(await ticketRow(b)).toMatchObject({ columnId: IN_PROGRESS, resolution: null })
    expect((await activityRows(b)).map((row) => row.action)).toEqual(['moved'])
    await expectSameOutcome('nobody')
  })

  it('a ticket that is already done is left as it is', async () => {
    await twins({
      columnId: DONE,
      resolution: "Won't Fix",
      resolvedAt: new Date('2026-01-01T10:00:00Z'),
    })
    const before = await ticketRow(b)

    expect((await push(b, 'fixes')).update).toMatchObject({ action: 'close', success: true })

    expect(await ticketRow(b)).toEqual(before)
    expect(await activityRows(b)).toEqual([])
    expect(eventsFor(b)).toEqual([])
  })
})
