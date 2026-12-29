/**
 * Integration tests: what a deleted user wrote stays, under their name, and an
 * admin-only record of the account is kept (PUNT-465).
 *
 * Real test database and real handlers; only the session is mocked, and the
 * password check compares with one known password.
 *
 * - Deleting an account (the user's own, an administrator's permanent delete,
 *   the bulk delete) writes one DeletedUser row and marks the comments,
 *   activity entries, tickets, attachments and sprints that pointed at the
 *   user. Nothing else about those rows changes.
 * - Project routes return the NAME of a deleted user and nothing else, to
 *   everybody. The username, email address and dates come from the admin
 *   route only.
 * - An administrator can erase the record: the content then names nobody.
 * - The username and email address of a deleted account are free again.
 */

import type { AsyncLocalStorage } from 'node:async_hooks'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

type Actor = { id: string; username: string; name: string; isSystemAdmin: boolean }

const session = vi.hoisted(() => ({
  store: null as AsyncLocalStorage<Actor> | null,
}))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const { ForbiddenError } = await import('@/lib/api-errors')
  const store = new AsyncLocalStorage<Actor>()
  session.store = store
  const current = async () => {
    const actor = store.getStore()
    if (!actor) throw new Error('no user is signed in for this request')
    return { ...actor, email: null, avatar: null, isActive: true }
  }
  return {
    ...original,
    requireAuth: vi.fn(current),
    requireSystemAdmin: vi.fn(async () => {
      const user = await current()
      if (!user.isSystemAdmin) throw new ForbiddenError('Forbidden: System admin required')
      return user
    }),
    getSessionBinding: vi.fn(async () => null),
  }
})

const PASSWORD = 'Right-Password-465'
vi.mock('@/lib/password', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/password')>()),
  verifyPassword: vi.fn(async (password: string) => password === PASSWORD),
}))

import { DELETE as ERASE_RECORD } from '@/app/api/admin/deleted-users/[id]/route'
import { GET as LIST_RECORDS } from '@/app/api/admin/deleted-users/route'
import { DELETE as ADMIN_DELETE_USER } from '@/app/api/admin/users/[username]/route'
import {
  POST as ADMIN_CREATE_USER,
  DELETE as ADMIN_DELETE_USERS,
} from '@/app/api/admin/users/route'
import { POST as REGISTER } from '@/app/api/auth/register/route'
import { DELETE as DELETE_ACCOUNT } from '@/app/api/me/account/route'
import { GET as ACTIVITY } from '@/app/api/projects/[projectId]/tickets/[ticketId]/activity/route'
import {
  DELETE as DELETE_COMMENT,
  PATCH as EDIT_COMMENT,
} from '@/app/api/projects/[projectId]/tickets/[ticketId]/comments/[commentId]/route'
import { GET as COMMENTS } from '@/app/api/projects/[projectId]/tickets/[ticketId]/comments/route'
import {
  DELETE as DELETE_TICKET,
  GET as TICKET,
} from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import { POST as RESTORE_TICKETS } from '@/app/api/projects/[projectId]/tickets/restore/route'
import { GET as TICKETS } from '@/app/api/projects/[projectId]/tickets/route'
import { GET as SEARCH } from '@/app/api/projects/[projectId]/tickets/search/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const P = 'gone465'
const PROJECT = `${P}-project`
const KEY = 'GONE465'
const COLUMN = `${P}-column`
const TICKET_ID = `${P}-ticket`
const COMMENT_ID = `${P}-comment`
const OTHER_COMMENT_ID = `${P}-other-comment`
const ACTIVITY_ID = `${P}-activity`
const ATTACHMENT_ID = `${P}-attachment`
const SPRINT_ID = `${P}-sprint`

/** Leaves. Username, name and email share no word, so a leak of one is not hidden by another. */
const JANE: Actor = {
  id: `${P}-jane`,
  username: `${P}janeuser`,
  name: 'Jane Doe',
  isSystemAdmin: false,
}
const JANE_EMAIL = `${P}.jane@example.com`
/** Ordinary member who stays and reads. */
const BOB: Actor = { id: `${P}-bob`, username: `${P}bob`, name: 'Bob Stays', isSystemAdmin: false }
/** Owns the project and is a system administrator. */
const ADMIN: Actor = {
  id: `${P}-admin`,
  username: `${P}admin`,
  name: 'Ada Admin',
  isSystemAdmin: true,
}
/** A second administrator, so that one of them can leave. */
const ADMIN_2: Actor = {
  id: `${P}-admin2`,
  username: `${P}admin2`,
  name: 'Alan Admin',
  isSystemAdmin: true,
}

const JOINED = new Date('2025-03-04T05:06:07.000Z')
const WRITTEN = new Date('2026-01-02T03:04:05.000Z')

type Result = { status: number; body: Record<string, unknown> }
type Json = Record<string, unknown>

function as<T>(actor: Actor, task: () => Promise<T>): Promise<T> {
  if (!session.store) throw new Error('the auth helpers were not mocked')
  return session.store.run(actor, task)
}

const json = (method: string, url: string, body?: unknown) =>
  new Request(`http://localhost${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })

const result = async (response: Response): Promise<Result> => ({
  status: response.status,
  body: await response.json(),
})

const deleteOwnAccount = (actor: Actor) =>
  as(actor, async () =>
    result(
      await DELETE_ACCOUNT(
        json('DELETE', '/api/me/account', {
          password: PASSWORD,
          confirmation: 'DELETE MY ACCOUNT',
        }),
      ),
    ),
  )

const deleteAsAdmin = (target: Actor, admin = ADMIN) =>
  as(admin, async () =>
    result(
      await ADMIN_DELETE_USER(
        json('DELETE', `/api/admin/users/${target.username}?permanent=true`, {
          confirmPassword: PASSWORD,
        }),
        { params: Promise.resolve({ username: target.username }) },
      ),
    ),
  )

const deleteSeveralAsAdmin = (targets: Actor[], admin = ADMIN) =>
  as(admin, async () =>
    result(
      await ADMIN_DELETE_USERS(
        json('DELETE', '/api/admin/users', {
          usernames: targets.map((t) => t.username),
          confirmPassword: PASSWORD,
        }),
      ),
    ),
  )

const ticketParams = { params: Promise.resolve({ projectId: KEY, ticketId: TICKET_ID }) }

async function commentsAs(actor: Actor): Promise<Json[]> {
  const response = await as(actor, () =>
    COMMENTS(json('GET', `/api/projects/${KEY}/tickets/${TICKET_ID}/comments`), ticketParams),
  )
  expect(response.status).toBe(200)
  return response.json()
}

async function activityAs(actor: Actor): Promise<Json[]> {
  const response = await as(actor, () =>
    ACTIVITY(json('GET', `/api/projects/${KEY}/tickets/${TICKET_ID}/activity`), ticketParams),
  )
  expect(response.status).toBe(200)
  return (await response.json()).entries
}

async function ticketAs(actor: Actor): Promise<Json> {
  const response = await as(actor, () =>
    TICKET(json('GET', `/api/projects/${KEY}/tickets/${TICKET_ID}`), ticketParams),
  )
  expect(response.status).toBe(200)
  return response.json()
}

async function ticketListAs(actor: Actor): Promise<Json[]> {
  const response = await as(actor, () =>
    TICKETS(json('GET', `/api/projects/${KEY}/tickets`), {
      params: Promise.resolve({ projectId: KEY }),
    }),
  )
  expect(response.status).toBe(200)
  return response.json()
}

async function searchAs(actor: Actor): Promise<Json[]> {
  const response = await as(actor, () =>
    SEARCH(json('GET', `/api/projects/${KEY}/tickets/search?q=Reported`), {
      params: Promise.resolve({ projectId: KEY }),
    }),
  )
  expect(response.status).toBe(200)
  return response.json()
}

const recordsAs = (actor: Actor) => as(actor, async () => LIST_RECORDS())

const eraseAs = (actor: Actor, id: string, body: unknown = { confirmPassword: PASSWORD }) =>
  as(actor, async () =>
    result(
      await ERASE_RECORD(json('DELETE', `/api/admin/deleted-users/${id}`, body), {
        params: Promise.resolve({ id }),
      }),
    ),
  )

async function cleanup() {
  await db.rateLimit.deleteMany({
    where: { OR: [{ identifier: { startsWith: P } }, { endpoint: 'auth/register' }] },
  })
  await db.project.deleteMany({ where: { id: PROJECT } })
  await db.user.deleteMany({
    where: { OR: [{ id: { startsWith: P } }, { username: { startsWith: P } }] },
  })
  await db.deletedUser.deleteMany({ where: { id: { startsWith: P } } })
}

/**
 * A project of ADMIN's with JANE and BOB as members, and one ticket that JANE
 * reported, commented on, changed and attached a file to, in a sprint she
 * completed. BOB commented on it too.
 */
async function seed() {
  await db.user.createMany({
    data: [
      { ...JANE, email: JANE_EMAIL, avatarColor: '#aa5500', passwordHash: 'x', createdAt: JOINED },
      { ...BOB, passwordHash: 'x' },
      { ...ADMIN, passwordHash: 'x' },
      { ...ADMIN_2, passwordHash: 'x' },
    ],
  })
  await db.project.create({
    data: {
      id: PROJECT,
      name: 'History',
      key: KEY,
      columns: { create: [{ id: COLUMN, name: 'To Do', order: 0 }] },
      roles: {
        create: [
          { id: `${P}-owner-role`, name: 'Owner', isDefault: true, position: 0 },
          { id: `${P}-member-role`, name: 'Member', isDefault: true, position: 1 },
        ],
      },
    },
  })
  await db.projectMember.createMany({
    data: [
      { userId: ADMIN.id, projectId: PROJECT, roleId: `${P}-owner-role` },
      { userId: JANE.id, projectId: PROJECT, roleId: `${P}-member-role` },
      { userId: BOB.id, projectId: PROJECT, roleId: `${P}-member-role` },
    ],
  })
  await db.sprint.create({
    data: {
      id: SPRINT_ID,
      name: 'Sprint 1',
      number: 1,
      projectId: PROJECT,
      status: 'completed',
      completedAt: WRITTEN,
      completedById: JANE.id,
    },
  })
  await db.ticket.create({
    data: {
      id: TICKET_ID,
      number: 1,
      title: 'Reported by somebody who left',
      order: 1,
      projectId: PROJECT,
      columnId: COLUMN,
      creatorId: JANE.id,
      createdAt: WRITTEN,
      updatedAt: WRITTEN,
    },
  })
  await db.comment.createMany({
    data: [
      {
        id: COMMENT_ID,
        content: 'What Jane wrote',
        ticketId: TICKET_ID,
        authorId: JANE.id,
        createdAt: WRITTEN,
        updatedAt: WRITTEN,
      },
      { id: OTHER_COMMENT_ID, content: 'What Bob wrote', ticketId: TICKET_ID, authorId: BOB.id },
    ],
  })
  await db.ticketActivity.create({
    data: {
      id: ACTIVITY_ID,
      ticketId: TICKET_ID,
      userId: JANE.id,
      action: 'updated',
      field: 'title',
      oldValue: 'Old title',
      newValue: 'Reported by somebody who left',
      createdAt: WRITTEN,
    },
  })
  await db.attachment.create({
    data: {
      id: ATTACHMENT_ID,
      ticketId: TICKET_ID,
      uploaderId: JANE.id,
      filename: 'notes.txt',
      mimeType: 'text/plain',
      size: 5,
      url: `/uploads/${P}-notes.txt`,
    },
  })
}

/** Everything a response could give away about JANE beyond her name. */
function expectNothingPrivate(payload: unknown) {
  const text = JSON.stringify(payload)
  expect(text).not.toContain(JANE.username)
  expect(text).not.toContain(JANE_EMAIL)
  expect(text).not.toContain('joinedAt')
  expect(text).not.toContain('deletedAt')
  expect(text).not.toContain('deletedByName')
}

const janeByName = { id: JANE.id, name: 'Jane Doe' }

beforeEach(async () => {
  await cleanup()
  await seed()
})

afterAll(cleanup)

describe.each([
  ['the user deletes their own account', () => deleteOwnAccount(JANE), null],
  ['an administrator deletes the user', () => deleteAsAdmin(JANE), ADMIN.name],
  ['an administrator deletes several users', () => deleteSeveralAsAdmin([JANE]), ADMIN.name],
] as const)('when %s', (_name, deleteJane, deletedByName) => {
  it('keeps a record of the account, without anything that signs in', async () => {
    const before = Date.now()

    expect((await deleteJane()).status).toBe(200)

    expect(await db.user.findUnique({ where: { id: JANE.id } })).toBeNull()
    const record = await db.deletedUser.findUniqueOrThrow({ where: { id: JANE.id } })
    expect(record).toMatchObject({
      id: JANE.id,
      name: 'Jane Doe',
      username: JANE.username,
      email: JANE_EMAIL,
      avatarColor: '#aa5500',
      joinedAt: JOINED,
      deletedByName,
    })
    expect(record.deletedAt.getTime()).toBeGreaterThanOrEqual(before - 1000)
    // The record has no column for a password, a 2FA secret or an API key
    expect(Object.keys(record).sort()).toEqual([
      'avatarColor',
      'deletedAt',
      'deletedByName',
      'email',
      'id',
      'joinedAt',
      'name',
      'username',
    ])
  })

  it('keeps what the user wrote, pointing at the record, and changes nothing else about it', async () => {
    expect((await deleteJane()).status).toBe(200)

    expect(await db.comment.findUniqueOrThrow({ where: { id: COMMENT_ID } })).toMatchObject({
      content: 'What Jane wrote',
      authorId: null,
      deletedAuthorId: JANE.id,
      // Not "edited": the dates are the ones the comment had
      createdAt: WRITTEN,
      updatedAt: WRITTEN,
    })
    expect(await db.ticketActivity.findUniqueOrThrow({ where: { id: ACTIVITY_ID } })).toMatchObject(
      { userId: null, deletedUserId: JANE.id, oldValue: 'Old title', createdAt: WRITTEN },
    )
    expect(await db.ticket.findUniqueOrThrow({ where: { id: TICKET_ID } })).toMatchObject({
      creatorId: null,
      deletedCreatorId: JANE.id,
      updatedAt: WRITTEN,
    })
    expect(await db.attachment.findUniqueOrThrow({ where: { id: ATTACHMENT_ID } })).toMatchObject({
      uploaderId: null,
      deletedUploaderId: JANE.id,
    })
    expect(await db.sprint.findUniqueOrThrow({ where: { id: SPRINT_ID } })).toMatchObject({
      completedById: null,
      deletedCompletedById: JANE.id,
    })
  })

  it('marks only that user’s rows', async () => {
    expect((await deleteJane()).status).toBe(200)

    expect(await db.comment.findUniqueOrThrow({ where: { id: OTHER_COMMENT_ID } })).toMatchObject({
      authorId: BOB.id,
      deletedAuthorId: null,
    })
    expect(await db.deletedUser.count({ where: { id: { startsWith: P } } })).toBe(1)
  })
})

describe('who deleted the account', () => {
  it('is the user, when an administrator deletes their own account through the admin route', async () => {
    expect((await deleteAsAdmin(ADMIN_2, ADMIN_2)).status).toBe(200)

    expect(await db.deletedUser.findUniqueOrThrow({ where: { id: ADMIN_2.id } })).toMatchObject({
      name: 'Alan Admin',
      deletedByName: null,
    })
  })

  it('falls back to the username for a user without a name', async () => {
    await db.user.update({ where: { id: JANE.id }, data: { name: '' } })

    expect((await deleteOwnAccount(JANE)).status).toBe(200)

    expect(await db.deletedUser.findUniqueOrThrow({ where: { id: JANE.id } })).toMatchObject({
      name: JANE.username,
    })
  })
})

describe('two deletions of the same user at the same moment', () => {
  it('delete the user once and write one record', async () => {
    for (let round = 0; round < 3; round++) {
      await cleanup()
      await seed()

      const results = await Promise.all([deleteOwnAccount(JANE), deleteAsAdmin(JANE)])

      expect(results.map((r) => r.status).sort()).toEqual([200, 404])
      expect(await db.deletedUser.count({ where: { id: JANE.id } })).toBe(1)
      expect(await db.comment.findUniqueOrThrow({ where: { id: COMMENT_ID } })).toMatchObject({
        authorId: null,
        deletedAuthorId: JANE.id,
      })
    }
  })
})

describe('a deletion that is refused', () => {
  it('writes no record and marks nothing', async () => {
    // BOB becomes the only owner of a project of his own
    await db.project.create({
      data: {
        id: `${P}-project-own`,
        name: 'Own',
        key: 'GONE465B',
        roles: { create: [{ id: `${P}-own-owner-role`, name: 'Owner', position: 0 }] },
      },
    })
    await db.projectMember.create({
      data: { userId: BOB.id, projectId: `${P}-project-own`, roleId: `${P}-own-owner-role` },
    })

    expect((await deleteOwnAccount(BOB)).status).toBe(400)

    expect(await db.deletedUser.count({ where: { id: BOB.id } })).toBe(0)
    expect(await db.comment.findUniqueOrThrow({ where: { id: OTHER_COMMENT_ID } })).toMatchObject({
      authorId: BOB.id,
      deletedAuthorId: null,
    })
    await db.project.delete({ where: { id: `${P}-project-own` } })
  })
})

describe.each([
  ['an ordinary member', BOB],
  ['a system administrator', ADMIN],
] as const)('what %s is told about a deleted user', (_who, reader) => {
  beforeEach(async () => {
    expect((await deleteOwnAccount(JANE)).status).toBe(200)
  })

  it('comments: the name, marked as a deleted author, and nothing else', async () => {
    const comments = await commentsAs(reader)

    const comment = comments.find((c) => c.id === COMMENT_ID)
    expect(comment).toMatchObject({
      content: 'What Jane wrote',
      author: null,
      deletedAuthor: janeByName,
    })
    // A comment by somebody who is still here has no deleted author
    expect(comments.find((c) => c.id === OTHER_COMMENT_ID)).toMatchObject({
      author: expect.objectContaining({ id: BOB.id, name: 'Bob Stays' }),
      deletedAuthor: null,
    })
    expectNothingPrivate(comments)
  })

  it('activity: the same for entries and for comments in the timeline', async () => {
    const entries = await activityAs(reader)

    expect(entries.find((e) => e.id === ACTIVITY_ID)).toMatchObject({
      type: 'activity',
      user: null,
      deletedUser: janeByName,
    })
    expect(entries.find((e) => e.id === COMMENT_ID)).toMatchObject({
      type: 'comment',
      user: null,
      deletedUser: janeByName,
    })
    expect(entries.find((e) => e.id === OTHER_COMMENT_ID)).toMatchObject({
      user: expect.objectContaining({ id: BOB.id }),
      deletedUser: null,
    })
    expectNothingPrivate(entries)
  })

  it('tickets: the reporter, in the ticket, the list and the search', async () => {
    const ticket = await ticketAs(reader)
    const list = await ticketListAs(reader)
    const found = await searchAs(reader)

    for (const row of [ticket, list.find((t) => t.id === TICKET_ID), found[0]]) {
      expect(row).toMatchObject({ id: TICKET_ID, creator: null, deletedCreator: janeByName })
    }
    expectNothingPrivate([ticket, list, found])
  })
})

describe('a ticket whose reporter was replaced after the first one was deleted', () => {
  it('names the reporter it has now, not the deleted one', async () => {
    expect((await deleteOwnAccount(JANE)).status).toBe(200)
    await db.ticket.update({ where: { id: TICKET_ID }, data: { creatorId: BOB.id } })

    expect(await ticketAs(BOB)).toMatchObject({
      creator: expect.objectContaining({ id: BOB.id }),
      deletedCreator: null,
    })
  })
})

describe('a comment by a deleted user', () => {
  beforeEach(async () => {
    expect((await deleteOwnAccount(JANE)).status).toBe(200)
  })

  const commentParams = {
    params: Promise.resolve({ projectId: KEY, ticketId: TICKET_ID, commentId: COMMENT_ID }),
  }
  const url = `/api/projects/${KEY}/tickets/${TICKET_ID}/comments/${COMMENT_ID}`

  it('has no author who could edit or delete it', async () => {
    const edited = await as(BOB, () =>
      EDIT_COMMENT(json('PATCH', url, { content: 'Bob rewrites Jane' }), commentParams),
    )
    const deleted = await as(BOB, () => DELETE_COMMENT(json('DELETE', url), commentParams))

    // 400 is what these routes answer to anybody who is not the author
    expect([edited.status, deleted.status]).toEqual([400, 400])
    expect(await edited.json()).toEqual({ error: 'You can only edit your own comments' })
    expect(await db.comment.findUniqueOrThrow({ where: { id: COMMENT_ID } })).toMatchObject({
      content: 'What Jane wrote',
    })
  })

  it('can still be moderated, and stays attributed to the deleted user', async () => {
    const edited = await as(ADMIN, () =>
      EDIT_COMMENT(json('PATCH', url, { content: 'Moderated' }), commentParams),
    )

    expect(edited.status).toBe(200)
    expect(await edited.json()).toMatchObject({
      content: 'Moderated',
      author: null,
      deletedAuthor: janeByName,
    })
  })
})

describe('the record of a deleted account', () => {
  beforeEach(async () => {
    expect((await deleteAsAdmin(JANE)).status).toBe(200)
  })

  it('is listed for system administrators, with the username, email address and dates', async () => {
    const response = await recordsAs(ADMIN)

    expect(response.status).toBe(200)
    const records: Json[] = await response.json()
    expect(records.find((r) => r.id === JANE.id)).toEqual({
      id: JANE.id,
      name: 'Jane Doe',
      username: JANE.username,
      email: JANE_EMAIL,
      avatarColor: '#aa5500',
      joinedAt: JOINED.toISOString(),
      deletedAt: expect.any(String),
      deletedByName: ADMIN.name,
    })
  })

  it('is refused to everybody else', async () => {
    const listed = await recordsAs(BOB)
    const erased = await eraseAs(BOB, JANE.id)

    expect(listed.status).toBe(403)
    expectNothingPrivate(await listed.json())
    expect(erased.status).toBe(403)
    expect(await db.deletedUser.count({ where: { id: JANE.id } })).toBe(1)
  })

  it('is erased only with the administrator’s password', async () => {
    expect(await eraseAs(ADMIN, JANE.id, {})).toMatchObject({
      status: 400,
      body: { reauthRequired: true },
    })
    expect(await eraseAs(ADMIN, JANE.id, { confirmPassword: 'wrong' })).toMatchObject({
      status: 401,
      body: { error: 'Invalid password' },
    })
    expect(await db.deletedUser.count({ where: { id: JANE.id } })).toBe(1)

    expect(await eraseAs(ADMIN, JANE.id)).toMatchObject({ status: 200, body: { success: true } })
    expect(await db.deletedUser.count({ where: { id: JANE.id } })).toBe(0)
  })

  it('once erased, leaves the content labelled as by a deleted user with no name', async () => {
    expect((await eraseAs(ADMIN, JANE.id)).status).toBe(200)

    const nobody = { id: JANE.id, name: null }
    for (const reader of [BOB, ADMIN]) {
      const comments = await commentsAs(reader)
      const entries = await activityAs(reader)
      const ticket = await ticketAs(reader)

      expect(comments.find((c) => c.id === COMMENT_ID)).toMatchObject({
        content: 'What Jane wrote',
        author: null,
        deletedAuthor: nobody,
      })
      expect(entries.find((e) => e.id === ACTIVITY_ID)).toMatchObject({
        user: null,
        deletedUser: nobody,
      })
      expect(ticket).toMatchObject({ creator: null, deletedCreator: nobody })
      expect(JSON.stringify([comments, entries, ticket])).not.toContain('Jane Doe')
    }
    const records: Json[] = await (await recordsAs(ADMIN)).json()
    expect(records.find((r) => r.id === JANE.id)).toBeUndefined()
  })

  it('answers 404 for a record that is not there', async () => {
    expect((await eraseAs(ADMIN, JANE.id)).status).toBe(200)

    expect((await eraseAs(ADMIN, JANE.id)).status).toBe(404)
    expect((await eraseAs(ADMIN, `${P}-nobody`)).status).toBe(404)
  })
})

describe('the username and email address of a deleted account', () => {
  beforeEach(async () => {
    expect((await deleteOwnAccount(JANE)).status).toBe(200)
  })

  it('can be registered again, as a new account that owns none of the old content', async () => {
    const response = await REGISTER(
      json('POST', '/api/auth/register', {
        username: JANE.username,
        email: JANE_EMAIL,
        name: 'Another Jane',
        password: 'A-New-Password-465',
      }),
    )

    expect(response.status).toBeLessThan(300)
    const created = await db.user.findFirstOrThrow({ where: { username: JANE.username } })
    expect(created.id).not.toBe(JANE.id)
    expect(created.email).toBe(JANE_EMAIL)
    // The old content is still the deleted user's, and the record is still there
    expect(await db.comment.findUniqueOrThrow({ where: { id: COMMENT_ID } })).toMatchObject({
      authorId: null,
      deletedAuthorId: JANE.id,
    })
    expect(await db.deletedUser.count({ where: { id: JANE.id } })).toBe(1)
  })

  it('can be given to a new user by an administrator', async () => {
    const response = await as(ADMIN, () =>
      ADMIN_CREATE_USER(
        json('POST', '/api/admin/users', {
          username: JANE.username,
          email: JANE_EMAIL,
          name: 'Another Jane',
          password: 'A-New-Password-465',
          confirmPassword: PASSWORD,
        }),
      ),
    )

    expect(response.status).toBeLessThan(300)
    expect(await db.user.count({ where: { username: JANE.username } })).toBe(1)
  })

  it('and that new account can be deleted in turn: two records, two ids', async () => {
    await db.user.create({
      data: {
        id: `${P}-jane-2`,
        username: JANE.username,
        email: JANE_EMAIL,
        name: 'Another Jane',
        passwordHash: 'x',
      },
    })
    const second: Actor = { ...JANE, id: `${P}-jane-2`, name: 'Another Jane' }

    expect((await deleteOwnAccount(second)).status).toBe(200)

    const records = await db.deletedUser.findMany({
      where: { username: JANE.username },
      orderBy: { name: 'asc' },
    })
    expect(records.map((r) => [r.id, r.name])).toEqual([
      [`${P}-jane-2`, 'Another Jane'],
      [JANE.id, 'Jane Doe'],
    ])
  })
})

describe('undoing the deletion of a ticket a deleted user wrote on', () => {
  const ticketUrl = `/api/projects/${KEY}/tickets/${TICKET_ID}`

  async function deleteTicket(): Promise<string> {
    const response = await as(ADMIN, () => DELETE_TICKET(json('DELETE', ticketUrl), ticketParams))
    expect(response.status).toBe(200)
    expect(await db.ticket.findUnique({ where: { id: TICKET_ID } })).toBeNull()
    return (await response.json()).undoToken
  }

  async function undo(undoToken: string): Promise<string[]> {
    const response = await as(ADMIN, () =>
      RESTORE_TICKETS(
        json('POST', `/api/projects/${KEY}/tickets/restore`, { undoTokens: [undoToken] }),
        { params: Promise.resolve({ projectId: KEY }) },
      ),
    )
    expect(response.status).toBe(200)
    return (await response.json()).notes
  }

  it.each([
    [
      'the user was deleted before the ticket',
      async () => {
        expect((await deleteAsAdmin(JANE)).status).toBe(200)
        return deleteTicket()
      },
    ],
    [
      'the user was deleted after the ticket, before the undo',
      async () => {
        const undoToken = await deleteTicket()
        expect((await deleteAsAdmin(JANE)).status).toBe(200)
        return undoToken
      },
    ],
  ])('brings their comment and history back under their name when %s', async (_when, act) => {
    const notes = await undo(await act())

    // Nothing of the user's is reported as left out
    expect(notes.filter((note) => /comment|reporter|deleted user/i.test(note))).toEqual([])
    expect(await db.comment.findUniqueOrThrow({ where: { id: COMMENT_ID } })).toMatchObject({
      content: 'What Jane wrote',
      authorId: null,
      deletedAuthorId: JANE.id,
      createdAt: WRITTEN,
    })
    expect(await db.ticketActivity.findUniqueOrThrow({ where: { id: ACTIVITY_ID } })).toMatchObject(
      { userId: null, deletedUserId: JANE.id },
    )
    expect(await db.ticket.findUniqueOrThrow({ where: { id: TICKET_ID } })).toMatchObject({
      creatorId: null,
      deletedCreatorId: JANE.id,
    })
    expect(await db.attachment.findUniqueOrThrow({ where: { id: ATTACHMENT_ID } })).toMatchObject({
      uploaderId: null,
      deletedUploaderId: JANE.id,
    })

    const comment = (await commentsAs(BOB)).find((c) => c.id === COMMENT_ID)
    expect(comment).toMatchObject({ author: null, deletedAuthor: janeByName })
    const entry = (await activityAs(BOB)).find((e) => e.id === ACTIVITY_ID)
    expect(entry).toMatchObject({ user: null, deletedUser: janeByName })
    expect((await ticketAs(BOB)).deletedCreator).toEqual(janeByName)
  })
})
