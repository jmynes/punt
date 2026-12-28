/**
 * Integration tests for taking back the activity entries of an undone change
 * (real test database, real permission checks, only the session is mocked).
 *
 * PATCH /tickets/[ticketId] answers with an undo token naming the entries it
 * wrote, signed for the user who made the change. POST activity/batch-delete
 * deletes what such a token names and nothing else: a member cannot delete
 * audit entries by listing their ids.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { ALL_PERMISSIONS } from '@/lib/permissions'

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

import { PATCH, DELETE as TICKET_DELETE } from '../../../route'
import { POST as BATCH_DELETE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const P = 'undo-activity'
const PROJECT = `${P}-project`
const KEY = 'UNDOA'
const COLUMN = `${P}-column`
const ALICE: Actor = {
  id: `${P}-alice`,
  username: `${P}-alice`,
  name: 'Alice',
  isSystemAdmin: false,
}
const MALLORY: Actor = {
  id: `${P}-mallory`,
  username: `${P}-mallory`,
  name: 'Mallory',
  isSystemAdmin: false,
}
/** Alice's ticket, with two audit entries of hers. */
const ALICES = `${P}-ticket-alice`
/** Two tickets of Mallory's. */
const MINE = `${P}-ticket-mine`
const MINE_TOO = `${P}-ticket-mine-too`

function as(user: Actor | null) {
  session.user = user
}

function jsonRequest(body: unknown, method = 'POST') {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Change a ticket as the current user. Answers with the `_activity` of the response. */
async function change(ticketId: string, updates: Record<string, unknown>) {
  const response = await PATCH(jsonRequest(updates, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  expect(response.status).toBe(200)
  const body = await response.json()
  return body._activity as {
    activityIds: string[]
    groupId: string | null
    undoToken: string | null
  }
}

/** Ask for activity entries of a ticket to be deleted, with exactly this body. */
async function batchDelete(ticketId: string, body: unknown) {
  const response = await BATCH_DELETE(jsonRequest(body), {
    params: Promise.resolve({ projectId: KEY, ticketId }),
  })
  return { status: response.status, body: await response.json() }
}

const activityIds = async (ticketId: string) =>
  (
    await db.ticketActivity.findMany({
      where: { ticketId },
      select: { id: true },
      orderBy: { id: 'asc' },
    })
  ).map((a) => a.id)

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT } })
  await db.user.deleteMany({ where: { id: { in: [ALICE.id, MALLORY.id] } } })
}

beforeEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
  await db.user.createMany({
    data: [ALICE, MALLORY].map((u) => ({
      id: u.id,
      username: u.username,
      name: u.name,
      passwordHash: 'x',
    })),
  })
  await db.project.create({
    data: {
      id: PROJECT,
      name: KEY,
      key: KEY,
      columns: { create: { id: COLUMN, name: 'To Do', order: 0 } },
    },
  })
  await db.role.createMany({
    data: [
      { id: `${P}-owner`, name: 'Owner', projectId: PROJECT, permissions: [...ALL_PERMISSIONS] },
      {
        id: `${P}-member`,
        name: 'Member',
        projectId: PROJECT,
        position: 1,
        permissions: ['tickets.create', 'tickets.manage_own'],
      },
    ],
  })
  await db.projectMember.createMany({
    data: [
      { userId: ALICE.id, projectId: PROJECT, roleId: `${P}-owner` },
      { userId: MALLORY.id, projectId: PROJECT, roleId: `${P}-member` },
    ],
  })
  const ticket = (id: string, number: number, creatorId: string) => ({
    id,
    number,
    title: id,
    order: number,
    projectId: PROJECT,
    columnId: COLUMN,
    creatorId,
  })
  await db.ticket.createMany({
    data: [
      ticket(ALICES, 1, ALICE.id),
      ticket(MINE, 2, MALLORY.id),
      ticket(MINE_TOO, 3, MALLORY.id),
    ],
  })
  await db.ticketActivity.createMany({
    data: [
      { id: `${P}-alice-1`, ticketId: ALICES, userId: ALICE.id, action: 'created' },
      {
        id: `${P}-alice-2`,
        ticketId: ALICES,
        userId: ALICE.id,
        action: 'updated',
        field: 'priority',
        groupId: `${P}-alice-group`,
      },
      { id: `${P}-mine-created`, ticketId: MINE, userId: MALLORY.id, action: 'created' },
    ],
  })
  as(MALLORY)
})

afterAll(async () => {
  await cleanup()
})

describe('POST activity/batch-delete', () => {
  it("takes back the entry of the user's own change, and only that", async () => {
    const activity = await change(MINE, { title: 'renamed' })
    expect(activity.activityIds).toHaveLength(1)
    expect(await activityIds(MINE)).toEqual([`${P}-mine-created`, ...activity.activityIds].sort())

    const result = await batchDelete(MINE, { undoToken: activity.undoToken })

    expect(result.status).toBe(200)
    expect(result.body).toEqual({ deleted: 1, alreadyUndone: false })
    expect(await activityIds(MINE)).toEqual([`${P}-mine-created`])
  })

  it('takes back all entries of a change to several fields, which are written as a group', async () => {
    const activity = await change(MINE, { title: 'renamed', priority: 'high', storyPoints: 3 })
    expect(activity.groupId).toEqual(expect.any(String))
    expect(await activityIds(MINE)).toHaveLength(4)

    const result = await batchDelete(MINE, { undoToken: activity.undoToken })

    expect(result.body).toEqual({ deleted: 3, alreadyUndone: false })
    expect(await activityIds(MINE)).toEqual([`${P}-mine-created`])
  })

  it("leaves entries of the same group alone that are not the user's", async () => {
    const activity = await change(MINE, { title: 'renamed', priority: 'high' })
    // An entry of Alice's that carries the same group id
    await db.ticketActivity.create({
      data: {
        id: `${P}-alice-in-group`,
        ticketId: MINE,
        userId: ALICE.id,
        action: 'updated',
        groupId: activity.groupId,
      },
    })

    await batchDelete(MINE, { undoToken: activity.undoToken })

    expect(await activityIds(MINE)).toEqual([`${P}-alice-in-group`, `${P}-mine-created`])
  })

  it('issues no token for a change that wrote no entries', async () => {
    const activity = await change(MINE, { title: MINE })

    expect(activity.activityIds).toEqual([])
    expect(activity.undoToken).toBeNull()
  })

  it.each([
    ['a list of entry ids', { activityIds: [`${P}-alice-1`, `${P}-alice-2`] }],
    ['a group id', { groupId: `${P}-alice-group` }],
    ['both', { groupId: `${P}-alice-group`, activityIds: [`${P}-alice-1`] }],
    ['a token that is a list of ids', { undoToken: [`${P}-alice-1`] }],
    ['nothing', {}],
  ])('refuses %s: entries cannot be named in the request', async (_name, body) => {
    const result = await batchDelete(ALICES, body)

    expect(result.status).toBe(400)
    expect(await activityIds(ALICES)).toEqual([`${P}-alice-1`, `${P}-alice-2`])
  })

  it("refuses the token of another user's change", async () => {
    as(ALICE)
    const alices = await change(ALICES, { title: 'renamed by Alice' })
    const before = await activityIds(ALICES)

    as(MALLORY)
    const result = await batchDelete(ALICES, { undoToken: alices.undoToken })

    expect(result.status).toBe(403)
    expect(await activityIds(ALICES)).toEqual(before)
  })

  it('refuses a token on another ticket than the one it was issued for', async () => {
    const activity = await change(MINE, { title: 'renamed' })
    const before = await activityIds(MINE)

    const result = await batchDelete(MINE_TOO, { undoToken: activity.undoToken })

    expect(result.status).toBe(400)
    expect(await activityIds(MINE)).toEqual(before)
  })

  it('refuses a token whose content was altered, and a token of another kind', async () => {
    const activity = await change(MINE, { title: 'renamed' })
    const before = await activityIds(MINE)
    const [version, payload, signature] = (activity.undoToken as string).split('.')
    const bytes = Buffer.from(payload, 'base64url')
    bytes[Math.floor(bytes.length / 2)] ^= 0x01
    const deleted = await TICKET_DELETE(new Request('http://localhost/api', { method: 'DELETE' }), {
      params: Promise.resolve({ projectId: KEY, ticketId: MINE_TOO }),
    })
    const ticketToken = (await deleted.json()).undoToken

    const altered = await batchDelete(MINE, {
      undoToken: `${version}.${bytes.toString('base64url')}.${signature}`,
    })
    const wrongKind = await batchDelete(MINE, { undoToken: ticketToken })

    expect(altered.status).toBe(400)
    expect(wrongKind.status).toBe(400)
    expect(await activityIds(MINE)).toEqual(before)
  })

  it('deletes nothing more when the same token is sent again', async () => {
    const activity = await change(MINE, { title: 'renamed' })
    await batchDelete(MINE, { undoToken: activity.undoToken })

    const again = await batchDelete(MINE, { undoToken: activity.undoToken })

    expect(again.status).toBe(200)
    expect(again.body).toEqual({ deleted: 0, alreadyUndone: true })
    expect(await activityIds(MINE)).toEqual([`${P}-mine-created`])
  })

  it('refuses a user who is not signed in or not a member of the project', async () => {
    const activity = await change(MINE, { title: 'renamed' })
    const before = await activityIds(MINE)

    as(null)
    const anonymous = await batchDelete(MINE, { undoToken: activity.undoToken })
    as(MALLORY)
    await db.projectMember.deleteMany({ where: { userId: MALLORY.id, projectId: PROJECT } })
    const removed = await batchDelete(MINE, { undoToken: activity.undoToken })

    expect(anonymous.status).toBe(401)
    expect(removed.status).toBe(403)
    expect(await activityIds(MINE)).toEqual(before)
  })
})
