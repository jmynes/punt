/**
 * Integration tests for undoing a ticket delete (real test database, real
 * permission checks, only the session is mocked).
 *
 * DELETE /tickets/[ticketId] answers with an undo token: a snapshot of what it
 * deleted, signed by the server for the user who deleted it. POST
 * /tickets/restore takes tokens and nothing else. The tests check that
 * - a restored ticket is exactly the ticket that was deleted: every column and
 *   every row that hung off it,
 * - something the ticket referred to that is gone by now is left out, with a
 *   note, instead of failing the restore,
 * - nothing can be restored that the server did not delete for this user.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { ALL_PERMISSIONS } from '@/lib/permissions'
import { placeTickets } from '@/lib/ticket-positions'
import {
  captureTicketSnapshot,
  TICKET_SNAPSHOT_RELATIONS,
  TICKET_SNAPSHOT_VERSION,
} from '@/lib/ticket-snapshot'
import { issueUndoToken, UNDO_TOKEN_TTL_MS } from '@/lib/undo-token'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

type Actor = { id: string; username: string; name: string; isSystemAdmin: boolean }

const session = vi.hoisted(() => ({ user: null as Actor | null }))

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

import { PATCH, DELETE as TICKET_DELETE } from '../../[ticketId]/route'
import { POST as BATCH } from '../../batch/route'
import { POST as CREATE } from '../../route'
import { POST as RESTORE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const P = 'undo-restore'
const PROJECT = `${P}-project`
const KEY = 'UNDOR'
const OTHER_PROJECT = `${P}-other-project`
const OTHER_KEY = 'UNDOO'

const actor = (name: string): Actor => ({
  id: `${P}-${name}`,
  username: `${P}-${name}`,
  name: name[0].toUpperCase() + name.slice(1),
  isSystemAdmin: false,
})
/** Owns the project: may delete any ticket. */
const ALICE = actor('alice')
/** Member with `tickets.manage_any`. */
const BOB = actor('bob')
/** Ordinary member: may create tickets and manage her own. */
const MALLORY = actor('mallory')
/** A user who is deleted in some tests. */
const GHOST = actor('ghost')
const USERS = [ALICE, BOB, MALLORY, GHOST]
/** The id of an account that was deleted before any of this: only its record id is left on rows. */
const FORMER = `${P}-former`

const COL_TODO = `${P}-col-todo`
const COL_DONE = `${P}-col-done`
const COL_EXTRA = `${P}-col-extra`
const OTHER_COL = `${P}-other-col`
const SPRINT_ACTIVE = `${P}-sprint-active`
const SPRINT_PAST = `${P}-sprint-past`
const LABEL_KEPT = `${P}-label-kept`
const LABEL_DOOMED = `${P}-label-doomed`
const AGENT = `${P}-agent`
const FULL = `${P}-ticket-full`
const CHILD_1 = `${P}-ticket-child-1`
const CHILD_2 = `${P}-ticket-child-2`
const LINKED_1 = `${P}-ticket-linked-1`
const LINKED_2 = `${P}-ticket-linked-2`

const at = (iso: string) => new Date(iso)

function as(user: Actor | null) {
  session.user = user
}

function jsonRequest(body: unknown, method = 'POST', headers: Record<string, string> = {}) {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

/** Delete a ticket through the API, as the current user. */
async function deleteTicket(ticketId: string, projectKey = KEY) {
  const response = await TICKET_DELETE(new Request('http://localhost/api', { method: 'DELETE' }), {
    params: Promise.resolve({ projectId: projectKey, ticketId }),
  })
  const body = await response.json()
  return { status: response.status, undoToken: body.undoToken as string }
}

/** Ask for a restore with exactly this request body, as the current user. */
async function restoreWith(body: unknown, projectKey = KEY, headers: Record<string, string> = {}) {
  const response = await RESTORE(jsonRequest(body, 'POST', headers), {
    params: Promise.resolve({ projectId: projectKey }),
  })
  return { status: response.status, body: await response.json() }
}

const restore = (undoTokens: string[], projectKey = KEY) => restoreWith({ undoTokens }, projectKey)

type Row = Record<string, unknown>

/**
 * Everything the database holds about a ticket, read with `SELECT *` so that a
 * column added later is compared without anyone having to remember it.
 * One key per kind of row a snapshot holds (see the schema test below).
 */
async function dump(ticketId: string) {
  const rows = (query: Prisma.Sql) => db.$queryRaw<Row[]>(query)
  return {
    ticket: await rows(Prisma.sql`SELECT * FROM "Ticket" WHERE id = ${ticketId}`),
    labels: (
      await db.label.findMany({
        where: { tickets: { some: { id: ticketId } } },
        select: { id: true },
        orderBy: { id: 'asc' },
      })
    ).map((l) => l.id),
    watchers: await rows(
      Prisma.sql`SELECT * FROM "TicketWatcher" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    comments: await rows(
      Prisma.sql`SELECT * FROM "Comment" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    attachments: await rows(
      Prisma.sql`SELECT * FROM "Attachment" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    links: await rows(
      Prisma.sql`SELECT * FROM "TicketLink" WHERE "fromTicketId" = ${ticketId} OR "toTicketId" = ${ticketId} ORDER BY id`,
    ),
    sprintHistory: await rows(
      Prisma.sql`SELECT * FROM "TicketSprintHistory" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    activities: await rows(
      Prisma.sql`SELECT * FROM "TicketActivity" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    edits: await rows(
      Prisma.sql`SELECT * FROM "TicketEdit" WHERE "ticketId" = ${ticketId} ORDER BY id`,
    ),
    // The subtasks, whole: re-attaching them must change nothing else about them
    childIds: await rows(
      Prisma.sql`SELECT * FROM "Ticket" WHERE "parentId" = ${ticketId} ORDER BY id`,
    ),
  }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PROJECT, OTHER_PROJECT] } } })
  await db.agent.deleteMany({ where: { id: AGENT } })
  await db.user.deleteMany({ where: { id: { in: USERS.map((u) => u.id) } } })
}

async function seedProject(projectId: string, key: string, columns: Array<[string, string]>) {
  await db.project.create({ data: { id: projectId, name: key, key } })
  await db.role.createMany({
    data: [
      {
        id: `${projectId}-owner`,
        name: 'Owner',
        projectId,
        position: 0,
        permissions: [...ALL_PERMISSIONS],
      },
      {
        id: `${projectId}-moderator`,
        name: 'Moderator',
        projectId,
        position: 1,
        permissions: ['tickets.create', 'tickets.manage_own', 'tickets.manage_any'],
      },
      {
        id: `${projectId}-member`,
        name: 'Member',
        projectId,
        position: 2,
        permissions: ['tickets.create', 'tickets.manage_own'],
      },
    ],
  })
  await db.projectMember.createMany({
    data: [
      { userId: ALICE.id, projectId, roleId: `${projectId}-owner` },
      { userId: BOB.id, projectId, roleId: `${projectId}-moderator` },
      { userId: MALLORY.id, projectId, roleId: `${projectId}-member` },
      { userId: GHOST.id, projectId, roleId: `${projectId}-member` },
    ],
  })
  await db.column.createMany({
    data: columns.map(([id, name], order) => ({ id, name, order, projectId })),
  })
}

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((u) => ({ id: u.id, username: u.username, name: u.name, passwordHash: 'x' })),
  })
  await seedProject(PROJECT, KEY, [
    [COL_TODO, 'To Do'],
    [COL_DONE, 'Done'],
    [COL_EXTRA, 'Extra'],
  ])
  await seedProject(OTHER_PROJECT, OTHER_KEY, [[OTHER_COL, 'To Do']])
  await db.sprint.createMany({
    data: [
      { id: SPRINT_PAST, name: 'Sprint 1', number: 1, status: 'completed', projectId: PROJECT },
      { id: SPRINT_ACTIVE, name: 'Sprint 2', number: 2, status: 'active', projectId: PROJECT },
    ],
  })
  await db.label.createMany({
    data: [
      { id: LABEL_KEPT, name: 'kept', color: '#00ff00', projectId: PROJECT },
      { id: LABEL_DOOMED, name: 'doomed', color: '#ff0000', projectId: PROJECT },
    ],
  })
  await db.agent.create({
    data: { id: AGENT, name: 'Robot', apiKeyHash: `${P}-agent-key`, ownerId: ALICE.id },
  })
}

/** The column of a ticket that nobody may leave at its default when seeding. */
const FULL_TICKET: Prisma.TicketUncheckedCreateInput = {
  id: FULL,
  number: 7,
  title: 'The whole ticket',
  description: 'Body with **markdown**',
  type: 'story',
  priority: 'critical',
  order: 3,
  storyPoints: 8,
  estimate: '2d',
  startDate: at('2026-01-05T00:00:00.000Z'),
  dueDate: at('2026-01-20T00:00:00.000Z'),
  createdAt: at('2025-11-03T08:15:30.123Z'),
  updatedAt: at('2025-12-24T17:45:00.456Z'),
  resolution: "Won't Fix",
  resolvedAt: at('2025-12-24T17:44:59.999Z'),
  environment: 'Production',
  affectedVersion: '1.2.0',
  fixVersion: '1.3.0',
  projectId: PROJECT,
  columnId: COL_DONE,
  assigneeId: BOB.id,
  creatorId: ALICE.id,
  // The first reporter's account was deleted; the ticket was given to Alice since
  deletedCreatorId: FORMER,
  sprintId: SPRINT_ACTIVE,
  isCarriedOver: true,
  carriedFromSprintId: SPRINT_PAST,
  carriedOverCount: 2,
  createdByAgentId: AGENT,
  createdByAgentIdSnapshot: AGENT,
  createdByAgentName: 'Robot',
  createdByAgentOwnerName: 'Alice',
}

/**
 * A ticket with something in every column and at least one row of everything
 * that can hang off a ticket, written by several users at known times.
 */
async function seedFullTicket() {
  await db.ticket.create({
    data: { ...FULL_TICKET, labels: { connect: [{ id: LABEL_KEPT }, { id: LABEL_DOOMED }] } },
  })
  const other = (
    id: string,
    number: number,
    extra: Partial<Prisma.TicketUncheckedCreateInput>,
  ) => ({ id, number, title: id, order: number, projectId: PROJECT, columnId: COL_TODO, ...extra })
  await db.ticket.createMany({
    data: [
      other(CHILD_1, 8, {
        type: 'subtask',
        parentId: FULL,
        updatedAt: at('2025-12-01T00:00:00.000Z'),
      }),
      other(CHILD_2, 9, {
        type: 'subtask',
        parentId: FULL,
        updatedAt: at('2025-12-02T00:00:00.000Z'),
      }),
      other(LINKED_1, 10, { creatorId: MALLORY.id }),
      other(LINKED_2, 11, { creatorId: MALLORY.id }),
    ],
  })
  await db.ticketWatcher.createMany({
    data: [
      {
        id: `${P}-watch-1`,
        ticketId: FULL,
        userId: ALICE.id,
        createdAt: at('2025-11-04T00:00:00Z'),
      },
      {
        id: `${P}-watch-2`,
        ticketId: FULL,
        userId: GHOST.id,
        createdAt: at('2025-11-05T00:00:00Z'),
      },
    ],
  })
  await db.comment.createMany({
    data: [
      {
        id: `${P}-comment-1`,
        content: 'Alice wrote this',
        ticketId: FULL,
        authorId: ALICE.id,
        createdAt: at('2025-11-10T10:00:00.000Z'),
        updatedAt: at('2025-11-11T11:00:00.000Z'),
      },
      {
        id: `${P}-comment-2`,
        content: 'Bob wrote this through an agent',
        ticketId: FULL,
        authorId: BOB.id,
        isSystemGenerated: true,
        source: 'mcp',
        agentId: AGENT,
        agentName: 'Robot',
        createdAt: at('2025-11-12T12:00:00.000Z'),
        updatedAt: at('2025-11-12T12:00:00.000Z'),
      },
      {
        id: `${P}-comment-3`,
        content: 'Ghost wrote this',
        ticketId: FULL,
        authorId: GHOST.id,
        createdAt: at('2025-11-13T13:00:00.000Z'),
        updatedAt: at('2025-11-13T13:00:00.000Z'),
      },
      {
        id: `${P}-comment-4`,
        content: 'Somebody whose account was deleted wrote this',
        ticketId: FULL,
        authorId: null,
        deletedAuthorId: FORMER,
        createdAt: at('2025-11-09T09:00:00.000Z'),
        updatedAt: at('2025-11-09T09:00:00.000Z'),
      },
    ],
  })
  await db.attachment.createMany({
    data: [
      {
        id: `${P}-attachment-1`,
        filename: 'design.png',
        mimeType: 'image/png',
        size: 12345,
        url: '/uploads/design.png',
        ticketId: FULL,
        uploaderId: BOB.id,
        createdAt: at('2025-11-14T14:00:00.000Z'),
      },
      {
        id: `${P}-attachment-2`,
        filename: 'old-notes.txt',
        mimeType: 'text/plain',
        size: 12,
        url: '/uploads/old-notes.txt',
        ticketId: FULL,
        uploaderId: null,
        deletedUploaderId: FORMER,
        createdAt: at('2025-11-09T09:30:00.000Z'),
      },
    ],
  })
  await db.ticketLink.createMany({
    data: [
      {
        id: `${P}-link-out`,
        fromTicketId: FULL,
        toTicketId: LINKED_1,
        linkType: 'blocks',
        createdAt: at('2025-11-15T15:00:00.000Z'),
      },
      {
        id: `${P}-link-in`,
        fromTicketId: LINKED_2,
        toTicketId: FULL,
        linkType: 'relates_to',
        createdAt: at('2025-11-16T16:00:00.000Z'),
      },
    ],
  })
  await db.ticketSprintHistory.createMany({
    data: [
      {
        id: `${P}-history-1`,
        ticketId: FULL,
        sprintId: SPRINT_PAST,
        addedAt: at('2025-11-03T09:00:00.000Z'),
        removedAt: at('2025-11-17T09:00:00.000Z'),
        entryType: 'added',
        exitStatus: 'carried_over',
      },
      {
        id: `${P}-history-2`,
        ticketId: FULL,
        sprintId: SPRINT_ACTIVE,
        addedAt: at('2025-11-17T09:00:00.000Z'),
        entryType: 'carried_over',
        carriedFromSprintId: SPRINT_PAST,
      },
    ],
  })
  await db.ticketActivity.createMany({
    data: [
      {
        id: `${P}-activity-1`,
        ticketId: FULL,
        userId: ALICE.id,
        action: 'created',
        createdAt: at('2025-11-03T08:15:30.200Z'),
      },
      {
        id: `${P}-activity-2`,
        ticketId: FULL,
        userId: BOB.id,
        action: 'updated',
        field: 'priority',
        oldValue: 'medium',
        newValue: 'critical',
        groupId: `${P}-group`,
        agentId: AGENT,
        agentName: 'Robot',
        createdAt: at('2025-11-20T10:00:00.000Z'),
      },
      {
        id: `${P}-activity-3`,
        ticketId: FULL,
        userId: null,
        deletedUserId: FORMER,
        action: 'updated',
        field: 'title',
        createdAt: at('2025-11-09T09:45:00.000Z'),
      },
    ],
  })
  await db.ticketEdit.create({
    data: {
      id: `${P}-edit-1`,
      ticketId: FULL,
      userId: BOB.id,
      field: 'title',
      oldValue: 'The ticket',
      newValue: 'The whole ticket',
      createdAt: at('2025-11-21T10:00:00.000Z'),
    },
  })
}

/** A plain ticket created by `creator` straight in the database. */
async function seedTicket(
  id: string,
  number: number,
  creator: Actor,
  extra: Partial<Prisma.TicketUncheckedCreateInput> = {},
  projectId = PROJECT,
) {
  await db.ticket.create({
    data: {
      id: `${P}-${id}`,
      number,
      title: id,
      order: number,
      projectId,
      columnId: projectId === PROJECT ? COL_TODO : OTHER_COL,
      creatorId: creator.id,
      ...extra,
    },
  })
  return `${P}-${id}`
}

beforeEach(async () => {
  vi.restoreAllMocks()
  await seed()
  as(ALICE)
})

afterAll(async () => {
  await cleanup()
})

/**
 * The field names of a ticket snapshot, by snapshot version: everything an
 * undo token of that version carries. One entry per version, kept for good.
 */
const SNAPSHOT_SHAPES: Record<number, Record<string, string>> = {
  1: {
    snapshot:
      'activities attachments blockedTicketActivityIds childIds comments edits labels links names rankAboveId sprintHistory ticket watchers',
    ticket:
      'affectedVersion assigneeId carriedFromSprintId carriedOverCount columnId createdAt createdByAgentId createdByAgentIdSnapshot createdByAgentName createdByAgentOwnerName creatorId description dueDate environment estimate fixVersion id isCarriedOver number order parentId priority projectId resolution resolvedAt sprintId startDate storyPoints title type updatedAt',
    labels: 'id name',
    watchers: 'createdAt id ticketId userId',
    comments:
      'agentId agentName authorId content createdAt id isSystemGenerated source ticketId updatedAt',
    attachments: 'createdAt filename id mimeType size ticketId uploaderId url',
    links: 'createdAt fromTicketId id linkType toTicketId',
    sprintHistory:
      'addedAt carriedFromSprintId entryType exitStatus id removedAt sprintId ticketId',
    activities:
      'action agentId agentName createdAt field groupId id newValue oldValue ticketId userId',
    edits: 'createdAt field id newValue oldValue ticketId userId',
    names: 'assignee column parentNumber projectKey sprint sprintCompleted',
  }, // Rows say which deleted account they belonged to (see @/lib/deleted-users)
  2: {
    snapshot:
      'activities attachments blockedTicketActivityIds childIds comments edits labels links names rankAboveId sprintHistory ticket watchers',
    ticket:
      'affectedVersion assigneeId carriedFromSprintId carriedOverCount columnId createdAt createdByAgentId createdByAgentIdSnapshot createdByAgentName createdByAgentOwnerName creatorId deletedCreatorId description dueDate environment estimate fixVersion id isCarriedOver number order parentId priority projectId resolution resolvedAt sprintId startDate storyPoints title type updatedAt',
    labels: 'id name',
    watchers: 'createdAt id ticketId userId',
    comments:
      'agentId agentName authorId content createdAt deletedAuthorId id isSystemGenerated source ticketId updatedAt',
    attachments: 'createdAt deletedUploaderId filename id mimeType size ticketId uploaderId url',
    links: 'createdAt fromTicketId id linkType toTicketId',
    sprintHistory:
      'addedAt carriedFromSprintId entryType exitStatus id removedAt sprintId ticketId',
    activities:
      'action agentId agentName createdAt deletedUserId field groupId id newValue oldValue ticketId userId',
    edits: 'createdAt field id newValue oldValue ticketId userId',
    names: 'assignee column parentNumber projectKey sprint sprintCompleted',
  },
}

describe('what a snapshot covers', () => {
  it('is compared in full by these tests: every kind of row a snapshot holds is dumped', async () => {
    await seedFullTicket()
    const dumped = await dump(FULL)

    const held = Object.values(TICKET_SNAPSHOT_RELATIONS).filter((key) => key !== 'reference')
    expect(Object.keys(dumped).sort()).toEqual(['ticket', ...held].sort())
    // ...and the seeded ticket has at least one of each
    for (const [key, rows] of Object.entries(dumped)) {
      expect(rows.length, `seeded ${key}`).toBeGreaterThan(0)
    }
  })

  it('has the shape recorded for its version: a change of shape needs a new version', async () => {
    await seedFullTicket()
    const snapshot = await db.$transaction((tx) => captureTicketSnapshot(tx, PROJECT, FULL))
    if (!snapshot) throw new Error('expected a snapshot')

    const keys = (value: object | undefined) =>
      Object.keys(value ?? {})
        .sort()
        .join(' ')
    const shape = {
      snapshot: keys(snapshot),
      ticket: keys(snapshot.ticket),
      labels: keys(snapshot.labels[0]),
      watchers: keys(snapshot.watchers[0]),
      comments: keys(snapshot.comments[0]),
      attachments: keys(snapshot.attachments[0]),
      links: keys(snapshot.links[0]),
      sprintHistory: keys(snapshot.sprintHistory[0]),
      activities: keys(snapshot.activities[0]),
      edits: keys(snapshot.edits[0]),
      names: keys(snapshot.names),
    }

    // A token issued before a deploy can be redeemed after it. If this fails,
    // the snapshot changed shape (a column was added, removed or renamed, or
    // a field of TicketSnapshot was): raise TICKET_SNAPSHOT_VERSION, so that
    // tokens of the old shape are refused instead of half-restored, and
    // record the new shape under the new version. Never edit a recorded one.
    expect(
      shape,
      `TicketSnapshot no longer has the shape recorded for version ${TICKET_SNAPSHOT_VERSION}`,
    ).toEqual(SNAPSHOT_SHAPES[TICKET_SNAPSHOT_VERSION])
  })

  it('is tested with a ticket that has a value of its own in every column', async () => {
    await seedFullTicket()
    const minimal = await db.ticket.create({
      data: { title: 'minimal', number: 99, order: 0, projectId: PROJECT, columnId: COL_TODO },
    })
    const full = await db.ticket.findUniqueOrThrow({ where: { id: FULL } })

    // A column that is left at its default here would also be "restored" by an
    // insert that forgot it. `parentId` is covered by the subtask test below.
    const sameAsDefault = Object.values(Prisma.TicketScalarFieldEnum).filter((column) => {
      const a = full[column]
      const b = minimal[column]
      return a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b
    })
    expect(sameAsDefault.sort()).toEqual(['parentId', 'projectId'])
  })

  it('is tested with rows that have a value in every column', async () => {
    await seedFullTicket()
    const { ticket: _ticket, labels: _labels, childIds: _children, ...related } = await dump(FULL)

    for (const [kind, rows] of Object.entries(related)) {
      const columns = Object.keys((rows as Row[])[0])
      const alwaysNull = columns.filter((column) =>
        (rows as Row[]).every((r) => r[column] === null),
      )
      expect(alwaysNull, `${kind}: columns no seeded row has a value in`).toEqual([])
    }
  })
})

describe('undoing a delete brings the ticket back exactly', () => {
  it('restores every column of the ticket and every row that hung off it', async () => {
    await seedFullTicket()
    const before = await dump(FULL)
    const blockedBefore = await dump(LINKED_1)

    const deleted = await deleteTicket(FULL)
    expect(deleted.status).toBe(200)
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
    // The ticket it was blocking was told that its blocker is gone
    expect((await dump(LINKED_1)).activities.map((a) => a.action)).toEqual([
      'blocker_deleted',
      'unblocked',
    ])
    // The delete took all of this with it...
    expect(await db.comment.count({ where: { ticketId: FULL } })).toBe(0)
    expect(await db.ticket.count({ where: { parentId: FULL } })).toBe(0)

    const restored = await restore([deleted.undoToken])

    // ...and the undo brought all of it back: same ids, authors and timestamps
    expect(restored.status).toBe(200)
    expect(restored.body.notes).toEqual([])
    expect(await dump(FULL)).toEqual(before)
    // The blocked ticket's history is as if the delete had not happened
    expect(await dump(LINKED_1)).toEqual(blockedBefore)
  })

  it('answers with the restored ticket as the board shows it', async () => {
    await seedFullTicket()
    const { undoToken } = await deleteTicket(FULL)

    const { body } = await restore([undoToken])

    expect(body.tickets).toHaveLength(1)
    expect(body.tickets[0]).toMatchObject({
      id: FULL,
      number: 7,
      title: 'The whole ticket',
      columnId: COL_DONE,
      createdAt: '2025-11-03T08:15:30.123Z',
      updatedAt: '2025-12-24T17:45:00.456Z',
      assignee: { id: BOB.id },
      creator: { id: ALICE.id },
      sprint: { id: SPRINT_ACTIVE },
    })
    expect(body.tickets[0].labels.map((l: { id: string }) => l.id).sort()).toEqual([
      LABEL_DOOMED,
      LABEL_KEPT,
    ])
    expect(body.tickets[0].watchers.map((w: { id: string }) => w.id).sort()).toEqual([
      ALICE.id,
      GHOST.id,
    ])
  })

  it('keeps the parent of a restored subtask', async () => {
    await seedFullTicket()
    const before = await dump(CHILD_1)
    expect(before.ticket[0].parentId).toBe(FULL)

    const { undoToken } = await deleteTicket(CHILD_1)
    await restore([undoToken])

    expect(await dump(CHILD_1)).toEqual(before)
  })

  it('restores several tickets in one request, in request order, all exactly', async () => {
    await seedFullTicket()
    const ids = [FULL, LINKED_1, LINKED_2]
    const before = await Promise.all(ids.map(dump))
    const tokens = []
    for (const id of ids) tokens.push((await deleteTicket(id)).undoToken)

    const restored = await restore([...tokens].reverse())

    expect(restored.status).toBe(200)
    expect(restored.body.tickets.map((t: { id: string }) => t.id)).toEqual([...ids].reverse())
    expect(restored.body.notes).toEqual([])
    // Including the links between them, which each delete saw differently
    expect(await Promise.all(ids.map(dump))).toEqual(before)
  })

  it.each([
    ['the parent first', [FULL, CHILD_1, CHILD_2]],
    ['the subtasks first', [CHILD_2, CHILD_1, FULL]],
  ])('re-attaches subtasks deleted together with their parent, %s', async (_name, order) => {
    await seedFullTicket()
    const before = await Promise.all([FULL, CHILD_1, CHILD_2].map(dump))
    const tokens = []
    for (const id of order) tokens.push((await deleteTicket(id)).undoToken)

    const restored = await restore(tokens)

    expect(restored.status).toBe(200)
    expect(restored.body.notes).toEqual([])
    expect(await Promise.all([FULL, CHILD_1, CHILD_2].map(dump))).toEqual(before)
  })

  it('does not spend a ticket number', async () => {
    await seedFullTicket()
    // The tickets were seeded without the counter: bring it up to date
    await db.project.update({ where: { id: PROJECT }, data: { nextTicketNumber: 12 } })
    const { undoToken } = await deleteTicket(FULL)
    const counter = () =>
      db.project
        .findUniqueOrThrow({ where: { id: PROJECT }, select: { nextTicketNumber: true } })
        .then((p) => p.nextTicketNumber)
    const counterBefore = await counter()

    await restore([undoToken])

    expect(await counter()).toBe(counterBefore)
  })

  it('announces the restored ticket and the tickets it changed to other tabs', async () => {
    await seedFullTicket()
    const { undoToken } = await deleteTicket(FULL)
    const emit = vi.spyOn(projectEvents, 'emitTicketEvent')

    await restoreWith({ undoTokens: [undoToken] }, KEY, { 'X-Tab-Id': 'tab-7' })

    const events = emit.mock.calls.map(([event]) => event)
    expect(events.filter((e) => e.type === 'ticket.created')).toEqual([
      expect.objectContaining({ ticketId: FULL, projectId: PROJECT, tabId: 'tab-7' }),
    ])
    // Subtasks attached again, tickets linked again: the tab that asked must
    // hear of these too, so they carry no tab id
    const updated = events.filter((e) => e.type === 'ticket.updated')
    expect(updated.map((e) => e.ticketId).sort()).toEqual(
      [CHILD_1, CHILD_2, LINKED_1, LINKED_2].sort(),
    )
    expect(updated.every((e) => e.tabId === undefined)).toBe(true)
  })

  it('lets the ticket be deleted and restored again', async () => {
    await seedFullTicket()
    const before = await dump(FULL)
    const first = await deleteTicket(FULL)
    await restore([first.undoToken])

    const second = await deleteTicket(FULL)
    const restored = await restore([second.undoToken])

    expect(restored.status).toBe(200)
    expect(await dump(FULL)).toEqual(before)
  })
})

describe('where a restored ticket sits', () => {
  const ranks = async () =>
    (
      await db.ticket.findMany({
        where: { projectId: PROJECT },
        select: { id: true, order: true },
        orderBy: [{ order: 'asc' }, { id: 'asc' }],
      })
    ).map((t) => `${t.id.replace(`${P}-`, '')}:${t.order}`)
  const updatedAt = async (id: string) =>
    (await db.ticket.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })).updatedAt

  it('takes its rank back and moves no other ticket when the rank is still free', async () => {
    for (const [index, id] of ['a', 'b', 'c', 'd'].entries()) {
      await seedTicket(id, 20 + index, ALICE, { order: index })
    }
    const { undoToken } = await deleteTicket(`${P}-c`)
    const others = await Promise.all(['a', 'b', 'd'].map((id) => dump(`${P}-${id}`)))

    await restore([undoToken])

    expect(await ranks()).toEqual(['a:0', 'b:1', 'c:2', 'd:3'])
    expect(await Promise.all(['a', 'b', 'd'].map((id) => dump(`${P}-${id}`)))).toEqual(others)
  })

  it('goes back below the ticket it was below when its rank was taken, and no two tickets share one', async () => {
    for (const [index, id] of ['a', 'b', 'c', 'd', 'e'].entries()) {
      await seedTicket(id, 20 + index, ALICE, { order: index })
    }
    const before = await dump(`${P}-c`)
    const { undoToken } = await deleteTicket(`${P}-c`)
    // Someone moves a ticket: the project is renumbered and d takes rank 2
    await db.$transaction((tx) => placeTickets(tx, PROJECT))
    expect(await ranks()).toEqual(['a:0', 'b:1', 'd:2', 'e:3'])
    const dUpdatedAt = await updatedAt(`${P}-d`)

    const restored = await restore([undoToken])

    expect(restored.status).toBe(200)
    expect(await ranks()).toEqual(['a:0', 'b:1', 'c:2', 'd:3', 'e:4'])
    expect(await dump(`${P}-c`)).toEqual(before)
    // Making room is not an edit of the tickets that moved down
    expect(await updatedAt(`${P}-d`)).toEqual(dUpdatedAt)
  })

  it('follows the ticket it was below, not its old rank, when tickets were moved above it', async () => {
    for (const [index, id] of ['a', 'b', 'c', 'd', 'e'].entries()) {
      await seedTicket(id, 20 + index, ALICE, { order: index })
    }
    const before = await dump(`${P}-c`)
    const { undoToken } = await deleteTicket(`${P}-c`)
    // Someone sends the last ticket to the top: every rank above c's shifts
    await db.$transaction((tx) =>
      placeTickets(tx, PROJECT, [{ ticketIds: [`${P}-e`], beforeTicketId: `${P}-a` }]),
    )
    expect(await ranks()).toEqual(['e:0', 'a:1', 'b:2', 'd:3'])

    await restore([undoToken])

    expect(await ranks()).toEqual(['e:0', 'a:1', 'b:2', 'c:3', 'd:4'])
    // Its rank is the only thing about it that changed
    const after = await dump(`${P}-c`)
    expect({ ...after, ticket: [{ ...after.ticket[0], order: 2 }] }).toEqual(before)
  })

  it('puts several tickets back between the tickets they were between', async () => {
    for (const [index, id] of ['a', 'b', 'c', 'd', 'e', 'f'].entries()) {
      await seedTicket(id, 20 + index, ALICE, { order: index })
    }
    const tokens = []
    for (const id of ['b', 'd']) tokens.push((await deleteTicket(`${P}-${id}`)).undoToken)
    await db.$transaction((tx) => placeTickets(tx, PROJECT))

    await restore(tokens)

    expect(await ranks()).toEqual(['a:0', 'b:1', 'c:2', 'd:3', 'e:4', 'f:5'])
  })

  it('is not edited by being put back: its last update stays what it was', async () => {
    // Ranks with gaps, so making room gives the restored ticket a new rank
    await seedTicket('a', 20, ALICE, { order: 0 })
    await seedTicket('b', 21, ALICE, { order: 3 })
    await seedTicket('c', 22, ALICE, { order: 4, updatedAt: at('2024-03-03T03:03:03.333Z') })
    await seedTicket('d', 23, ALICE, { order: 5 })
    const { undoToken } = await deleteTicket(`${P}-c`)
    await db.$executeRaw`UPDATE "Ticket" SET "order" = 4 WHERE id = ${`${P}-d`}`

    await restore([undoToken])

    expect(await ranks()).toEqual(['a:0', 'b:1', 'c:2', 'd:3'])
    expect(await updatedAt(`${P}-c`)).toEqual(at('2024-03-03T03:03:03.333Z'))
  })
})

describe('what the ticket referred to is gone by the time of the undo', () => {
  /** Delete the full ticket, let `meanwhile` happen, undo. */
  async function undoAfter(meanwhile: () => Promise<unknown>, ticketId = FULL) {
    await seedFullTicket()
    const before = await dump(ticketId)
    const { undoToken } = await deleteTicket(ticketId)
    await meanwhile()
    const restored = await restore([undoToken])
    return { before, restored, after: await dump(ticketId) }
  }

  const notesOf = (restored: { body: { notes: Array<{ key: string; notes: string[] }> } }) =>
    restored.body.notes.flatMap((n) => n.notes.map((note) => `${n.key}: ${note}`))

  it('restores without a label that was deleted, and says which', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.label.delete({ where: { id: LABEL_DOOMED } }),
    )

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-7: without label "doomed" (deleted)'])
    expect(restored.body.notes[0].ticketId).toBe(FULL)
    expect(after).toEqual({ ...before, labels: [LABEL_KEPT] })
  })

  it('restores without a sprint that was deleted, and without its history there', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.sprint.delete({ where: { id: SPRINT_ACTIVE } }),
    )

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-7: without its sprint "Sprint 2" (deleted)'])
    expect(after).toEqual({
      ...before,
      ticket: [{ ...before.ticket[0], sprintId: null }],
      sprintHistory: before.sprintHistory.filter((h) => h.sprintId !== SPRINT_ACTIVE),
    })
  })

  it('forgets the sprint a ticket was carried over from when that sprint was deleted', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.sprint.delete({ where: { id: SPRINT_PAST } }),
    )

    expect(restored.status).toBe(200)
    // Nothing the user sees is missing, so there is nothing to tell
    expect(restored.body.notes).toEqual([])
    expect(after).toEqual({
      ...before,
      ticket: [{ ...before.ticket[0], carriedFromSprintId: null }],
      sprintHistory: before.sprintHistory.filter((h) => h.sprintId !== SPRINT_PAST),
    })
  })

  it('keeps a resolved ticket in its sprint when the sprint was completed meanwhile', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.sprint.update({ where: { id: SPRINT_ACTIVE }, data: { status: 'completed' } }),
    )

    expect(restored.body.notes).toEqual([])
    expect(after).toEqual(before)
  })

  it('puts an unresolved ticket in the backlog when its sprint was completed meanwhile', async () => {
    const open = await seedTicket('open', 20, ALICE, { sprintId: SPRINT_ACTIVE })
    const { undoToken } = await deleteTicket(open)
    await db.sprint.update({ where: { id: SPRINT_ACTIVE }, data: { status: 'completed' } })

    const restored = await restore([undoToken])

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual([
      'UNDOR-20: in the backlog (its sprint "Sprint 2" was completed)',
    ])
    expect((await db.ticket.findUniqueOrThrow({ where: { id: open } })).sprintId).toBeNull()
  })

  it('restores a subtask without a parent that was deleted, and names the parent', async () => {
    const { before, restored, after } = await undoAfter(
      () => db.ticket.delete({ where: { id: FULL } }),
      CHILD_1,
    )

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-8: without its parent UNDOR-7 (deleted)'])
    expect(after).toEqual({ ...before, ticket: [{ ...before.ticket[0], parentId: null }] })
  })

  it('restores what a user wrote who was deleted since, attributed to the deleted account', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.user.delete({ where: { id: GHOST.id } }),
    )

    expect(restored.status).toBe(200)
    // Only the watcher entry went with the user; the comment is kept
    expect(notesOf(restored)).toEqual(['UNDOR-7: without 1 watcher (deleted)'])
    expect(after).toEqual({
      ...before,
      watchers: before.watchers.filter((w) => w.userId !== GHOST.id),
      comments: before.comments.map((c) =>
        c.authorId === GHOST.id ? { ...c, authorId: null, deletedAuthorId: GHOST.id } : c,
      ),
    })
  })

  it('restores without an assignee and reporter who were deleted, keeping the rest', async () => {
    const { before, restored, after } = await undoAfter(async () => {
      await db.agent.deleteMany({ where: { id: AGENT } })
      await db.user.delete({ where: { id: BOB.id } })
    })

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-7: without its assignee Bob (deleted)'])
    expect(after).toEqual({
      ...before,
      // The agent row is gone too; its name stays in the snapshot columns
      ticket: [{ ...before.ticket[0], assigneeId: null, createdByAgentId: null }],
      // As for a ticket that was there when the account was deleted: what the
      // user wrote, attached and changed stays, pointing at the deleted account
      comments: before.comments.map((c) =>
        c.authorId === BOB.id ? { ...c, authorId: null, deletedAuthorId: BOB.id } : c,
      ),
      attachments: before.attachments.map((a) =>
        a.uploaderId === BOB.id ? { ...a, uploaderId: null, deletedUploaderId: BOB.id } : a,
      ),
      activities: before.activities.map((a) =>
        a.userId === BOB.id ? { ...a, userId: null, deletedUserId: BOB.id } : a,
      ),
      edits: [],
    })
  })

  it('keeps an assignee who only left the project, as on a ticket that was never deleted', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.projectMember.deleteMany({ where: { userId: BOB.id, projectId: PROJECT } }),
    )

    expect(restored.body.notes).toEqual([])
    expect(after).toEqual(before)
  })

  it("restores into the first column when the ticket's column was deleted", async () => {
    const stray = await seedTicket('stray', 21, ALICE, { columnId: COL_EXTRA })
    const { undoToken } = await deleteTicket(stray)
    await db.column.delete({ where: { id: COL_EXTRA } })

    const restored = await restore([undoToken])

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-21: in "To Do" (its column "Extra" was deleted)'])
    expect((await db.ticket.findUniqueOrThrow({ where: { id: stray } })).columnId).toBe(COL_TODO)
  })

  it('restores without a link to a ticket that was deleted', async () => {
    const { before, restored, after } = await undoAfter(() =>
      db.ticket.delete({ where: { id: LINKED_1 } }),
    )

    expect(restored.status).toBe(200)
    expect(notesOf(restored)).toEqual(['UNDOR-7: without 1 link to deleted tickets'])
    expect(after).toEqual({
      ...before,
      links: before.links.filter((l) => l.toTicketId !== LINKED_1),
    })
  })

  it('leaves a former subtask alone that has found another parent', async () => {
    const adopter = `${P}-adopter`
    const { before, restored, after } = await undoAfter(async () => {
      await seedTicket('adopter', 22, ALICE, { type: 'story' })
      await db.ticket.update({ where: { id: CHILD_1 }, data: { parentId: adopter } })
    })

    expect(restored.status).toBe(200)
    expect(after.childIds.map((c) => c.id)).toEqual([CHILD_2])
    expect(after.childIds).toEqual(before.childIds.filter((c) => c.id === CHILD_2))
    expect((await db.ticket.findUniqueOrThrow({ where: { id: CHILD_1 } })).parentId).toBe(adopter)
  })

  it("does not close a loop when a former subtask became the parent's ancestor", async () => {
    // FULL was a child of `top`; `mid` was a child of FULL. While FULL is
    // deleted, `top` is moved under `mid`.
    await seedFullTicket()
    const top = await seedTicket('top', 23, ALICE, { type: 'epic' })
    const mid = await seedTicket('mid', 24, ALICE, { type: 'story', parentId: FULL })
    await db.ticket.update({ where: { id: FULL }, data: { parentId: top } })
    const { undoToken } = await deleteTicket(FULL)
    await db.ticket.update({ where: { id: top }, data: { parentId: mid } })

    const restored = await restore([undoToken])

    expect(restored.status).toBe(200)
    const parentOf = async (id: string) =>
      (await db.ticket.findUniqueOrThrow({ where: { id } })).parentId
    expect(await parentOf(FULL)).toBe(top)
    expect(await parentOf(top)).toBe(mid)
    // `mid` is not attached to FULL again: FULL -> top -> mid -> FULL would be a loop
    expect(await parentOf(mid)).toBeNull()
  })

  it('still refuses when the ticket itself cannot come back: its number was taken', async () => {
    await seedFullTicket()
    const { undoToken } = await deleteTicket(FULL)
    await seedTicket('squatter', 7, BOB)

    const restored = await restore([undoToken])

    expect(restored.status).toBe(409)
    expect(restored.body.error).toBe(
      'UNDOR-7 cannot be restored: its number is in use by another ticket',
    )
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
  })
})

describe('only what the server deleted for this user can be restored', () => {
  /** Alice deletes the full ticket and holds its token. */
  async function aliceDeletes() {
    await seedFullTicket()
    as(ALICE)
    return (await deleteTicket(FULL)).undoToken
  }

  const ticketCount = () => db.ticket.count({ where: { projectId: PROJECT } })

  it('lets the user who deleted a ticket undo it: an ordinary member, her own ticket', async () => {
    as(MALLORY)
    const mine = await seedTicket('mine', 30, MALLORY)
    await db.comment.create({
      data: {
        id: `${P}-alice-on-mine`,
        content: 'Alice commented on it',
        ticketId: mine,
        authorId: ALICE.id,
        createdAt: at('2025-10-01T00:00:00.000Z'),
      },
    })
    const before = await dump(mine)
    const deleted = await deleteTicket(mine)
    expect(deleted.status).toBe(200)

    const restored = await restore([deleted.undoToken])

    // Alice's comment is Alice's again, dated as it was: the server restored
    // it from what it deleted, not from anything Mallory sent
    expect(restored.status).toBe(200)
    expect(await dump(mine)).toEqual(before)
  })

  it('refuses a token that was issued to another user', async () => {
    const undoToken = await aliceDeletes()

    as(MALLORY)
    const restored = await restore([undoToken])

    expect(restored.status).toBe(403)
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
  })

  it.each([
    ['a ticket described in the request', { tickets: [{ id: 'forged', number: 7, title: 'x' }] }],
    ['a snapshot in place of a token', { undoTokens: [{ ticket: { id: 'forged', number: 7 } }] }],
    ['an identity to restore', { undoTokens: [], restore: { id: 'forged', number: 7 } }],
    ['no tokens', { undoTokens: [] }],
    ['nothing', {}],
  ])('refuses %s', async (_name, body) => {
    await seedFullTicket()
    as(MALLORY)
    const count = await ticketCount()

    const restored = await restoreWith(body)

    expect(restored.status).toBe(400)
    expect(await ticketCount()).toBe(count)
  })

  it('refuses a real token whose content was altered', async () => {
    const undoToken = await aliceDeletes()
    const [version, payload, signature] = undoToken.split('.')
    const bytes = Buffer.from(payload, 'base64url')
    bytes[Math.floor(bytes.length / 2)] ^= 0x01

    const restored = await restore([`${version}.${bytes.toString('base64url')}.${signature}`])

    expect(restored.status).toBe(400)
    expect(restored.body.error).toBe('This undo is not valid')
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
  })

  it('refuses a snapshot the user made up and signed herself', async () => {
    await seedFullTicket()
    as(MALLORY)
    // What a real token holds, but for a ticket that was never deleted: a
    // comment in Alice's name on a number of Mallory's choosing
    const forged = {
      ticket: { ...FULL_TICKET, id: `${P}-forged`, number: 6, creatorId: ALICE.id },
      labels: [],
      watchers: [],
      comments: [
        {
          id: `${P}-forged-comment`,
          content: 'I approve',
          ticketId: `${P}-forged`,
          authorId: ALICE.id,
        },
      ],
      attachments: [],
      links: [],
      sprintHistory: [],
      activities: [],
      edits: [],
      childIds: [],
      names: { projectKey: KEY, column: 'Done', sprint: null, sprintCompleted: false },
    }
    vi.stubEnv('AUTH_SECRET', 'a-secret-mallory-chose')
    const token = issueUndoToken(
      { kind: 'ticket', projectId: PROJECT, userId: MALLORY.id, version: TICKET_SNAPSHOT_VERSION },
      forged,
    )
    vi.unstubAllEnvs()

    const restored = await restore([token as string])

    expect(restored.status).toBe(400)
    expect(await db.ticket.findUnique({ where: { id: `${P}-forged` } })).toBeNull()
    expect(await db.comment.findUnique({ where: { id: `${P}-forged-comment` } })).toBeNull()
  })

  it('refuses a token after it has expired', async () => {
    const undoToken = await aliceDeletes()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now')

    clock.mockReturnValue(now + UNDO_TOKEN_TTL_MS + 1000)
    const late = await restore([undoToken])
    clock.mockReturnValue(now + UNDO_TOKEN_TTL_MS - 60_000)
    const inTime = await restore([undoToken])

    expect(late.status).toBe(410)
    expect(late.body.error).toBe('This undo has expired')
    expect(inTime.status).toBe(200)
  })

  it('refuses a token from another project', async () => {
    as(MALLORY)
    const elsewhere = await seedTicket('elsewhere', 1, MALLORY, {}, OTHER_PROJECT)
    const { undoToken } = await deleteTicket(elsewhere, OTHER_KEY)

    const restored = await restore([undoToken], KEY)

    expect(restored.status).toBe(403)
    expect(await db.ticket.count({ where: { id: elsewhere } })).toBe(0)
  })

  it('refuses a token of another kind', async () => {
    await seedFullTicket()
    as(MALLORY)
    const own = await seedTicket('own', 31, MALLORY)
    const patched = await PATCH(jsonRequest({ title: 'renamed' }, 'PATCH'), {
      params: Promise.resolve({ projectId: KEY, ticketId: own }),
    })
    const { _activity } = await patched.json()
    expect(_activity.undoToken).toEqual(expect.any(String))

    const restored = await restore([_activity.undoToken])

    expect(restored.status).toBe(400)
  })

  it('refuses the same token twice in one request, and a token that was used already', async () => {
    const undoToken = await aliceDeletes()
    const count = await ticketCount()

    const twice = await restore([undoToken, undoToken])
    expect(twice.status).toBe(400)
    expect(await ticketCount()).toBe(count)

    expect((await restore([undoToken])).status).toBe(200)
    const before = await dump(FULL)
    const again = await restore([undoToken])

    // Not acted on a second time: the ticket is answered as it is and nothing
    // is written (see single-use.db.test.ts for what a used token cannot do)
    expect(again.status).toBe(200)
    expect(again.body.alreadyRestored).toEqual([FULL])
    expect(await dump(FULL)).toEqual(before)
    expect(await db.comment.count({ where: { ticketId: FULL } })).toBe(4)
  })

  it('refuses a snapshot of another version than the server writes now', async () => {
    await seedFullTicket()
    as(ALICE)
    // What a server before (or after) a change to the snapshot would have issued
    const snapshot = await db.$transaction((tx) => captureTicketSnapshot(tx, PROJECT, FULL))
    await db.ticket.delete({ where: { id: FULL } })
    const binding = { kind: 'ticket', projectId: PROJECT, userId: ALICE.id } as const
    const older = issueUndoToken({ ...binding, version: TICKET_SNAPSHOT_VERSION - 1 }, snapshot)
    const current = issueUndoToken({ ...binding, version: TICKET_SNAPSHOT_VERSION }, snapshot)

    const refused = await restore([older as string])

    expect(refused.status).toBe(410)
    expect(refused.body.error).toBe(
      'This undo was made by an earlier version of the app and can no longer be used',
    )
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
    expect((await restore([current as string])).status).toBe(200)
  })

  it('restores none of the tickets when one token is refused', async () => {
    await seedFullTicket()
    as(MALLORY)
    const mine = await seedTicket('mine', 30, MALLORY)
    const own = (await deleteTicket(mine)).undoToken
    as(ALICE)
    const alices = (await deleteTicket(FULL)).undoToken

    as(MALLORY)
    const restored = await restore([own, alices])

    expect(restored.status).toBe(403)
    expect(await db.ticket.findUnique({ where: { id: mine } })).toBeNull()
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
  })

  it('refuses a user who is no longer a member of the project, and one who is not signed in', async () => {
    as(MALLORY)
    const mine = await seedTicket('mine', 30, MALLORY)
    const { undoToken } = await deleteTicket(mine)

    await db.projectMember.deleteMany({ where: { userId: MALLORY.id, projectId: PROJECT } })
    const removed = await restore([undoToken])
    as(null)
    const anonymous = await restore([undoToken])

    expect(removed.status).toBe(403)
    expect(anonymous.status).toBe(401)
    expect(await db.ticket.findUnique({ where: { id: mine } })).toBeNull()
  })
})

describe('the ways a restore used to be requested are closed', () => {
  const batch = async (tickets: unknown[]) => {
    const response = await BATCH(jsonRequest({ tickets }), {
      params: Promise.resolve({ projectId: KEY }),
    })
    return { status: response.status, body: await response.json() }
  }

  it('refuses a batch that claims the id and number of a deleted ticket', async () => {
    await seedFullTicket()
    as(ALICE)
    await deleteTicket(FULL)
    as(MALLORY)

    const claimed = await batch([
      { title: 'mine now', columnId: COL_TODO, restore: { id: FULL, number: 7 } },
    ])

    expect(claimed.status).toBe(400)
    expect(await db.ticket.findUnique({ where: { id: FULL } })).toBeNull()
    expect(await db.ticket.count({ where: { projectId: PROJECT, number: 7 } })).toBe(0)
  })

  it('refuses a batch that claims a number the project never issued', async () => {
    as(MALLORY)

    const claimed = await batch([
      { title: 'new', columnId: COL_TODO },
      { title: 'forged', columnId: COL_TODO, restore: { id: `${P}-forged`, number: 500 } },
    ])

    expect(claimed.status).toBe(400)
    expect(await db.ticket.count({ where: { projectId: PROJECT } })).toBe(0)
  })

  it.each([
    ['a batch', 'batch'],
    ['a single create', 'create'],
  ])('ignores a creation date, id, number and reporter sent with %s', async (_name, how) => {
    as(MALLORY)
    const started = Date.now()
    const forged = {
      title: 'backdated',
      columnId: COL_DONE,
      id: `${P}-chosen-id`,
      number: 500,
      createdAt: '2019-05-05T00:00:00.000Z',
      updatedAt: '2019-05-05T00:00:00.000Z',
      resolution: 'Done',
      resolvedAt: '2019-06-06T00:00:00.000Z',
      creatorId: ALICE.id,
    }

    if (how === 'batch') {
      expect((await batch([forged])).status).toBe(201)
    } else {
      const response = await CREATE(jsonRequest(forged), {
        params: Promise.resolve({ projectId: KEY }),
      })
      expect(response.status).toBe(201)
    }

    const [row] = await db.ticket.findMany({ where: { projectId: PROJECT } })
    expect(row.id).not.toBe(`${P}-chosen-id`)
    expect(row.number).toBe(1)
    expect(row.creatorId).toBe(MALLORY.id)
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(started - 1000)
    expect(row.resolvedAt?.getTime()).toBeGreaterThanOrEqual(started - 1000)
  })
})
