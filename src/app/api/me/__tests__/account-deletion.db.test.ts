/**
 * Integration tests for permanently deleting a user (real test database, auth mocked):
 * DELETE /api/me/account and DELETE /api/admin/users/[username]?permanent=true.
 *
 * A user is given a row in EVERY relation that points at the User model, then
 * deleted. The relations are not listed by hand: they are read from the
 * generated Prisma client (which relation fields have type User) and from the
 * database catalog (which foreign keys reference "User", and what each does on
 * delete). A relation added to the schema later fails these tests until it has
 * a fixture row here and a delete rule that cannot block the deletion.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { projectEvents, type UserEvent } from '@/lib/events'

const PREFIX = 'acct-del'
const DOOMED_ID = `${PREFIX}-doomed`
const DOOMED_USERNAME = `${PREFIX}-doomed`
const BYSTANDER_ID = `${PREFIX}-bystander`
const ADMIN_ID = `${PREFIX}-admin`
const PROJECT_ID = `${PREFIX}-project`
const COLUMN_ID = `${PREFIX}-column`
const ROLE_ID = `${PREFIX}-role`
const AGENT_ID = `${PREFIX}-agent`
const AGENT_KEY_HASH = `${PREFIX}-agent-key-hash`

const session = vi.hoisted(() => ({ userId: '' }))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => ({ id: session.userId })),
  requireSystemAdmin: vi.fn(async () => ({ id: session.userId })),
}))
// The password is re-entered to confirm; these tests are not about that check
vi.mock('@/lib/password', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/password')>()),
  verifyPassword: vi.fn().mockResolvedValue(true),
}))

import { DELETE as ADMIN_DELETE_USER } from '@/app/api/admin/users/[username]/route'
import { DELETE as DELETE_ACCOUNT } from '@/app/api/me/account/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

// ============================================================================
// The relations that point at User, from the schema itself
// ============================================================================

/** `Model.field` for every relation field of type User, from the generated client. */
function relationsToUser(): string[] {
  const dataModel = (
    db as unknown as {
      _runtimeDataModel: {
        models: Record<string, { fields: Array<{ name: string; kind: string; type: string }> }>
      }
    }
  )._runtimeDataModel
  const relations: string[] = []
  for (const [model, definition] of Object.entries(dataModel.models)) {
    for (const field of definition.fields) {
      if (field.kind === 'object' && field.type === 'User' && model !== 'User') {
        relations.push(`${model}.${field.name}`)
      }
    }
  }
  return relations.sort()
}

interface ForeignKey {
  table: string
  column: string
  referencedTable: string
  /** pg_constraint.confdeltype: c = cascade, n = set null, r = restrict, a = no action, d = set default */
  onDelete: string
}

async function foreignKeys(): Promise<ForeignKey[]> {
  return db.$queryRaw<ForeignKey[]>`
    SELECT child.relname AS "table", a.attname AS "column", parent.relname AS "referencedTable",
           c.confdeltype::text AS "onDelete"
    FROM pg_constraint c
    JOIN pg_class child ON child.oid = c.conrelid
    JOIN pg_class parent ON parent.oid = c.confrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
    ORDER BY 1, 2`
}

async function foreignKeysToUser(): Promise<ForeignKey[]> {
  return (await foreignKeys()).filter((key) => key.referencedTable === 'User')
}

// ============================================================================
// One row per relation
// ============================================================================

interface FixtureRow {
  /** The table and foreign-key column that hold the reference to the user */
  table: string
  column: string
  /** Primary key of the row that was created */
  id: string
  /** What deleting the user does to this row */
  afterDeletion: 'row deleted' | 'row kept, reference cleared'
}

const soon = () => new Date(Date.now() + 3_600_000)
let ticketNumber = 0
const newTicket = (data: Record<string, unknown>) =>
  db.ticket.create({
    data: {
      number: ++ticketNumber,
      title: `Ticket ${ticketNumber}`,
      order: ticketNumber,
      projectId: PROJECT_ID,
      columnId: COLUMN_ID,
      ...data,
    },
  })

/**
 * Creates the row that holds each relation, for the user with the given id.
 * Keyed by `Model.field`: the keys must be exactly the relations the schema has.
 */
const FIXTURES: Record<string, (userId: string) => Promise<FixtureRow>> = {
  'Account.user': async (userId) => {
    const row = await db.account.create({
      data: { userId, type: 'oauth', provider: PREFIX, providerAccountId: userId },
    })
    return { table: 'Account', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
  'Session.user': async (userId) => {
    const row = await db.session.create({
      data: { userId, sessionToken: `${PREFIX}-session-${userId}`, expires: soon() },
    })
    return { table: 'Session', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
  'Invitation.sender': async (userId) => {
    const row = await db.invitation.create({
      data: {
        email: `${PREFIX}-invited@example.com`,
        senderId: userId,
        projectId: PROJECT_ID,
        expiresAt: soon(),
      },
    })
    return {
      table: 'Invitation',
      column: 'senderId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'ProjectMember.user': async (userId) => {
    const row = await db.projectMember.create({
      data: { userId, projectId: PROJECT_ID, roleId: ROLE_ID },
    })
    return { table: 'ProjectMember', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
  'Sprint.completedBy': async (userId) => {
    const row = await db.sprint.create({
      data: {
        name: 'Finished sprint',
        projectId: PROJECT_ID,
        status: 'completed',
        completedAt: new Date(),
        completedById: userId,
      },
    })
    return {
      table: 'Sprint',
      column: 'completedById',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'Ticket.assignee': async (userId) => {
    const row = await newTicket({ assigneeId: userId, creatorId: BYSTANDER_ID })
    return {
      table: 'Ticket',
      column: 'assigneeId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'Ticket.creator': async (userId) => {
    const row = await newTicket({ creatorId: userId })
    return {
      table: 'Ticket',
      column: 'creatorId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'TicketWatcher.user': async (userId) => {
    const ticket = await newTicket({ creatorId: BYSTANDER_ID })
    const row = await db.ticketWatcher.create({ data: { userId, ticketId: ticket.id } })
    return { table: 'TicketWatcher', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
  'TicketEdit.user': async (userId) => {
    const ticket = await newTicket({ creatorId: BYSTANDER_ID })
    const row = await db.ticketEdit.create({
      data: { userId, ticketId: ticket.id, field: 'title', oldValue: 'a', newValue: 'b' },
    })
    return { table: 'TicketEdit', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
  'TicketActivity.user': async (userId) => {
    const ticket = await newTicket({ creatorId: BYSTANDER_ID })
    const row = await db.ticketActivity.create({
      data: { userId, ticketId: ticket.id, action: 'updated', field: 'title' },
    })
    return {
      table: 'TicketActivity',
      column: 'userId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'Comment.author': async (userId) => {
    const ticket = await newTicket({ creatorId: BYSTANDER_ID })
    const row = await db.comment.create({
      data: { authorId: userId, ticketId: ticket.id, content: 'A comment by the leaving user' },
    })
    // Kept since PUNT-465: what a deleted user wrote stays, attributed to the
    // record of the deleted account (deleted-user-history.db.test.ts)
    return {
      table: 'Comment',
      column: 'authorId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'Attachment.uploader': async (userId) => {
    const ticket = await newTicket({ creatorId: BYSTANDER_ID })
    const row = await db.attachment.create({
      data: {
        uploaderId: userId,
        ticketId: ticket.id,
        filename: 'notes.txt',
        mimeType: 'text/plain',
        size: 5,
        url: `/uploads/${PREFIX}-notes.txt`,
      },
    })
    return {
      table: 'Attachment',
      column: 'uploaderId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  // The record of who stored an uploaded file. The file stays with its
  // project, readable by that project's members, no longer attributed.
  'Upload.uploader': async (userId) => {
    const row = await db.upload.create({
      data: { uploaderId: userId, projectId: PROJECT_ID, path: `${PREFIX}-notes-${userId}.txt` },
    })
    return {
      table: 'Upload',
      column: 'uploaderId',
      id: row.id,
      afterDeletion: 'row kept, reference cleared',
    }
  },
  'PasswordResetToken.user': async (userId) => {
    const row = await db.passwordResetToken.create({
      data: { userId, tokenHash: `${PREFIX}-reset-${userId}`, expiresAt: soon() },
    })
    return {
      table: 'PasswordResetToken',
      column: 'userId',
      id: row.id,
      afterDeletion: 'row deleted',
    }
  },
  'EmailVerificationToken.user': async (userId) => {
    const row = await db.emailVerificationToken.create({
      data: {
        userId,
        tokenHash: `${PREFIX}-verify-${userId}`,
        email: `${PREFIX}@example.com`,
        expiresAt: soon(),
      },
    })
    return {
      table: 'EmailVerificationToken',
      column: 'userId',
      id: row.id,
      afterDeletion: 'row deleted',
    }
  },
  // What generating an MCP API key leaves behind (POST /api/me/mcp-key)
  'Agent.owner': async (userId) => {
    const row = await db.agent.create({
      data: { id: AGENT_ID, ownerId: userId, name: 'Claude', apiKeyHash: AGENT_KEY_HASH },
    })
    await db.user.update({
      where: { id: userId },
      data: { mcpApiKey: AGENT_KEY_HASH, mcpApiKeyHint: 'abcd' },
    })
    return { table: 'Agent', column: 'ownerId', id: row.id, afterDeletion: 'row deleted' }
  },
  'ChatSession.user': async (userId) => {
    const row = await db.chatSession.create({
      data: {
        userId,
        name: 'A chat',
        projectId: PROJECT_ID,
        messages: { create: [{ role: 'user', content: 'hello' }] },
      },
    })
    return { table: 'ChatSession', column: 'userId', id: row.id, afterDeletion: 'row deleted' }
  },
}

async function countWhere(table: string, column: string, value: string): Promise<number> {
  // Identifiers come from the catalog and the fixtures above, never from input
  const rows = await db.$queryRawUnsafe<Array<{ count: number }>>(
    `SELECT COUNT(*)::int AS "count" FROM "${table}" WHERE "${column}" = $1`,
    value,
  )
  return rows[0].count
}

async function removeTestData() {
  await db.rateLimit.deleteMany({ where: { endpoint: 'me/account/delete' } })
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  // Agents first: a database that does not cascade them yet would refuse the users
  await db.agent.deleteMany({ where: { id: { startsWith: PREFIX } } })
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } })
  // Upload rows outlive their project and their uploader (the file is still stored)
  await db.upload.deleteMany({ where: { path: { startsWith: PREFIX } } })
  // The records of the accounts these tests deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { startsWith: PREFIX } } })
}

/** A user with a row in every relation, in a project that belongs to somebody else. */
async function createDoomedUserWithEverything(): Promise<Record<string, FixtureRow>> {
  await db.user.createMany({
    data: [
      { id: DOOMED_ID, username: DOOMED_USERNAME, name: 'Leaving User', passwordHash: 'x' },
      {
        id: BYSTANDER_ID,
        username: `${PREFIX}-bystander`,
        name: 'Staying User',
        passwordHash: 'x',
      },
      {
        id: ADMIN_ID,
        username: `${PREFIX}-admin`,
        name: 'Admin',
        passwordHash: 'x',
        isSystemAdmin: true,
      },
    ],
  })
  await db.project.create({
    data: {
      id: PROJECT_ID,
      name: 'Shared project',
      key: 'ACCTDEL',
      columns: { create: [{ id: COLUMN_ID, name: 'To Do', order: 0 }] },
      roles: { create: [{ id: ROLE_ID, name: 'Member' }] },
    },
  })

  const rows: Record<string, FixtureRow> = {}
  for (const [relation, create] of Object.entries(FIXTURES)) {
    rows[relation] = await create(DOOMED_ID)
  }
  return rows
}

/**
 * Resolves once `count` database sessions are waiting for a lock. A test that
 * holds a row uses it to know that the requests it started have all got as far
 * as that row, so what follows does not depend on how fast each one ran.
 * (Database tests run one file at a time, and this file has the database to
 * itself: the only sessions that can be waiting are the requests under test.)
 */
async function waitForBlockedSessions(count: number) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (waiting >= count) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${count} requests to reach the held row`)
}

/** Long enough for requests held behind a row lock on a busy machine. */
const HELD = { timeout: 30_000, maxWait: 30_000 }

function selfDeleteRequest(): Request {
  return new Request('http://localhost/api/me/account', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'acting-tab' },
    body: JSON.stringify({ password: 'whatever', confirmation: 'DELETE MY ACCOUNT' }),
  })
}

async function deleteOwnAccount(userId: string) {
  session.userId = userId
  const response = await DELETE_ACCOUNT(selfDeleteRequest())
  return { status: response.status, body: await response.json() }
}

async function deleteAsAdmin(username: string, actorId = ADMIN_ID) {
  session.userId = actorId
  const response = await ADMIN_DELETE_USER(
    new Request(`http://localhost/api/admin/users/${username}?permanent=true`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'acting-tab' },
      body: JSON.stringify({ confirmPassword: 'whatever' }),
    }),
    { params: Promise.resolve({ username }) },
  )
  return { status: response.status, body: await response.json() }
}

describe('permanently deleting a user', () => {
  let received: UserEvent[]
  let unsubscribe: () => void

  beforeEach(async () => {
    ticketNumber = 0
    await removeTestData()
    received = []
    unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))
  })

  afterEach(() => {
    unsubscribe()
  })

  afterAll(async () => {
    await removeTestData()
  })

  describe('the relations that point at User', () => {
    it('all have a fixture row in this test', () => {
      // A relation added to the schema must be added to FIXTURES, with what
      // deleting the user is meant to do to it
      expect(Object.keys(FIXTURES).sort()).toEqual(relationsToUser())
    })

    it('are the foreign keys the database has, and none of them can block a deletion', async () => {
      const keys = await foreignKeysToUser()

      expect(keys).toHaveLength(relationsToUser().length)
      // Cascade or set null. Restrict and no action make the DELETE fail.
      expect(keys.filter((key) => key.onDelete !== 'c' && key.onDelete !== 'n')).toEqual([])
    })

    it('cascade only into tables whose own dependents cannot block either', async () => {
      // Deleting the user deletes rows in other tables (agents, chat sessions,
      // ...). Whatever refers to THOSE rows must give way too.
      const keys = await foreignKeys()
      const deletedWithUser = new Set(['User'])
      for (let grew = true; grew; ) {
        grew = false
        for (const key of keys) {
          if (
            deletedWithUser.has(key.referencedTable) &&
            key.onDelete === 'c' &&
            !deletedWithUser.has(key.table)
          ) {
            deletedWithUser.add(key.table)
            grew = true
          }
        }
      }

      const blocking = keys.filter(
        (key) =>
          deletedWithUser.has(key.referencedTable) && key.onDelete !== 'c' && key.onDelete !== 'n',
      )
      expect(blocking).toEqual([])
    })
  })

  describe.each([
    { path: 'DELETE /api/me/account', run: () => deleteOwnAccount(DOOMED_ID), action: undefined },
    {
      path: 'DELETE /api/admin/users/[username]?permanent=true',
      run: () => deleteAsAdmin(DOOMED_USERNAME),
      action: 'deleted',
    },
  ])('$path', ({ run, action }) => {
    it('deletes a user who has a row in every relation, and leaves nothing pointing at them', async () => {
      const rows = await createDoomedUserWithEverything()
      const keys = await foreignKeysToUser()

      // The fixtures cover every foreign key, and each one really holds a row
      expect(
        Object.values(rows)
          .map((row) => `${row.table}.${row.column}`)
          .sort(),
      ).toEqual(keys.map((key) => `${key.table}.${key.column}`).sort())
      for (const key of keys) {
        expect(
          await countWhere(key.table, key.column, DOOMED_ID),
          `${key.table}.${key.column} before`,
        ).toBeGreaterThan(0)
      }
      // A ticket the user's agent created, and a comment somebody else wrote
      const agentTicket = await newTicket({
        creatorId: BYSTANDER_ID,
        createdByAgentId: AGENT_ID,
        createdByAgentIdSnapshot: AGENT_ID,
        createdByAgentName: 'Claude',
      })
      const otherComment = await db.comment.create({
        data: {
          authorId: BYSTANDER_ID,
          ticketId: rows['Ticket.creator'].id,
          content: 'A comment by somebody else on the leaving user’s ticket',
        },
      })
      const ticketsBefore = await db.ticket.count({ where: { projectId: PROJECT_ID } })

      const { status, body } = await run()

      expect(body).toMatchObject({ success: true, ...(action && { action }) })
      expect(status).toBe(200)
      expect(await db.user.findUnique({ where: { id: DOOMED_ID } })).toBeNull()

      // Nothing refers to the user any more
      for (const key of keys) {
        expect(
          await countWhere(key.table, key.column, DOOMED_ID),
          `${key.table}.${key.column} after`,
        ).toBe(0)
      }
      // Rows that were the user's own are gone; shared content stays, unattributed
      for (const [relation, row] of Object.entries(rows)) {
        expect(await countWhere(row.table, 'id', row.id), `${relation}: ${row.afterDeletion}`).toBe(
          row.afterDeletion === 'row deleted' ? 0 : 1,
        )
      }
      expect(await db.chatMessage.count({ where: { session: { userId: DOOMED_ID } } })).toBe(0)

      // The project and other people's content are untouched
      expect(await db.ticket.count({ where: { projectId: PROJECT_ID } })).toBe(ticketsBefore)
      expect(await db.comment.findUnique({ where: { id: otherComment.id } })).not.toBeNull()
      expect(await db.user.count({ where: { id: { in: [BYSTANDER_ID, ADMIN_ID] } } })).toBe(2)
      // The agent's ticket keeps its attribution snapshot, without the agent row
      expect(await db.ticket.findUnique({ where: { id: agentTicket.id } })).toMatchObject({
        createdByAgentId: null,
        createdByAgentIdSnapshot: AGENT_ID,
        createdByAgentName: 'Claude',
        creatorId: BYSTANDER_ID,
      })

      // The deleted user's open tabs are told to sign out
      expect(received).toEqual([
        expect.objectContaining({
          type: 'user.updated',
          userId: DOOMED_ID,
          tabId: 'acting-tab',
          changes: { sessionInvalidated: true },
        }),
      ])
    })

    it('deletes a user who only has an MCP API key', async () => {
      await db.user.create({
        data: { id: DOOMED_ID, username: DOOMED_USERNAME, name: 'Leaving User', passwordHash: 'x' },
      })
      await db.user.create({
        data: {
          id: ADMIN_ID,
          username: `${PREFIX}-admin`,
          name: 'Admin',
          passwordHash: 'x',
          isSystemAdmin: true,
        },
      })
      await FIXTURES['Agent.owner'](DOOMED_ID)

      const { status } = await run()

      expect(status).toBe(200)
      expect(await db.user.findUnique({ where: { id: DOOMED_ID } })).toBeNull()
      expect(await db.agent.count({ where: { id: AGENT_ID } })).toBe(0)
    })

    it('answers 404, not 500, to the second of two deletions of the same user at the same moment', async () => {
      await createDoomedUserWithEverything()

      // Hold the user's row until both requests have looked the user up and
      // are waiting to delete them: the second then finds the row gone
      const held = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${DOOMED_ID} FOR UPDATE`
        const both = Promise.all([run(), run()])
        await waitForBlockedSessions(2)
        return { both }
      }, HELD)

      const results = (await held.both).sort((a, b) => a.status - b.status)
      expect(results.map((result) => result.status)).toEqual([200, 404])
      expect(results[1].body).toEqual({ error: 'Not found: this item no longer exists' })
      expect(await db.user.count({ where: { id: DOOMED_ID } })).toBe(0)
    }, 60_000)

    it('removes the rate limit counters kept under the user’s id and username', async () => {
      await createDoomedUserWithEverything()
      await db.rateLimit.createMany({
        data: [
          { identifier: DOOMED_ID, endpoint: 'me/2fa', count: 2 },
          { identifier: DOOMED_ID, endpoint: 'auth/reauth', count: 1 },
          { identifier: DOOMED_USERNAME, endpoint: 'auth/login', count: 3 },
          { identifier: `${PREFIX}-bystander`, endpoint: 'auth/login', count: 4 },
        ],
      })

      const { status } = await run()

      expect(status).toBe(200)
      // An admin who deletes someone else confirms with their own password,
      // which is counted under the admin's id: that counter is not the deleted
      // user's, and a correct confirmation leaves it at zero
      const left = await db.rateLimit.findMany({ where: { identifier: { startsWith: PREFIX } } })
      expect(
        left.filter((row) => row.identifier !== ADMIN_ID).map((row) => row.identifier),
      ).toEqual([`${PREFIX}-bystander`])
      expect(left.filter((row) => row.identifier === ADMIN_ID).map((row) => row.count)).toEqual(
        action === 'deleted' ? [0] : [],
      )
    })
  })

  describe('what else names the account', () => {
    const settingsEditor = async () =>
      (await db.systemSettings.findUnique({ where: { id: 'system-settings' } }))?.updatedBy

    it('clears the id from "settings last changed by", and leaves another admin\'s there', async () => {
      await createDoomedUserWithEverything()
      const before = await db.systemSettings.upsert({
        where: { id: 'system-settings' },
        create: { id: 'system-settings', updatedBy: DOOMED_ID },
        update: { updatedBy: DOOMED_ID },
      })
      try {
        await deleteAsAdmin(DOOMED_USERNAME)

        expect(await db.user.count({ where: { id: DOOMED_ID } })).toBe(0)
        expect(await settingsEditor()).toBeNull()
        // The settings themselves were not changed
        expect(
          (await db.systemSettings.findUnique({ where: { id: 'system-settings' } }))?.updatedAt,
        ).toEqual(before.updatedAt)

        await db.systemSettings.update({
          where: { id: 'system-settings' },
          data: { updatedBy: ADMIN_ID },
        })
        await db.user.create({
          data: { id: DOOMED_ID, username: DOOMED_USERNAME, name: 'Again', passwordHash: 'x' },
        })
        await deleteAsAdmin(DOOMED_USERNAME)
        expect(await settingsEditor()).toBe(ADMIN_ID)
      } finally {
        await db.systemSettings.update({
          where: { id: 'system-settings' },
          data: { updatedBy: null },
        })
      }
    })

    it('removes the invitations sent to the address of the account, whatever its case', async () => {
      await createDoomedUserWithEverything()
      await db.user.update({
        where: { id: DOOMED_ID },
        data: { email: 'Leaving_User@acct-del.example' },
      })
      await db.invitation.createMany({
        data: [
          { email: 'leaving_user@ACCT-DEL.example', projectId: PROJECT_ID, expiresAt: soon() },
          // "_" is not a wildcard: this is somebody else's address
          { email: 'leavingXuser@acct-del.example', projectId: PROJECT_ID, expiresAt: soon() },
        ],
      })

      await deleteAsAdmin(DOOMED_USERNAME)

      expect(await db.user.count({ where: { id: DOOMED_ID } })).toBe(0)
      expect(
        (
          await db.invitation.findMany({
            where: { email: { endsWith: '@acct-del.example', mode: 'insensitive' } },
          })
        ).map((invitation) => invitation.email),
      ).toEqual(['leavingXuser@acct-del.example'])
    })
  })

  describe('refusals', () => {
    // Administrators that another test file left in the shared test database
    // must not count as "another administrator who remains"
    let strangers: string[] = []

    beforeEach(async () => {
      const rows = await db.user.findMany({
        where: { isSystemAdmin: true, isActive: true, NOT: { id: { startsWith: PREFIX } } },
        select: { id: true },
      })
      strangers = rows.map((row) => row.id)
      await db.user.updateMany({ where: { id: { in: strangers } }, data: { isActive: false } })
    })

    afterEach(async () => {
      await db.user.updateMany({ where: { id: { in: strangers } }, data: { isActive: true } })
    })

    it('refuses the only system administrator, with the reason, and deletes nothing', async () => {
      const rows = await createDoomedUserWithEverything()
      await db.user.update({ where: { id: DOOMED_ID }, data: { isSystemAdmin: true } })
      await db.user.update({ where: { id: ADMIN_ID }, data: { isSystemAdmin: false } })
      // A disabled administrator does not count as one that is left
      await db.user.update({
        where: { id: BYSTANDER_ID },
        data: { isSystemAdmin: true, isActive: false },
      })

      const own = await deleteOwnAccount(DOOMED_ID)
      const byAdmin = await deleteAsAdmin(DOOMED_USERNAME, DOOMED_ID)

      for (const { status, body } of [own, byAdmin]) {
        expect(status).toBe(400)
        expect(body).toEqual({ error: 'Cannot delete the only system administrator account' })
      }
      expect(await db.user.findUnique({ where: { id: DOOMED_ID } })).not.toBeNull()
      for (const [relation, row] of Object.entries(rows)) {
        expect(await countWhere(row.table, 'id', row.id), relation).toBe(1)
      }
      expect(received).toEqual([])
    })

    it('lets a system administrator leave while another active one remains', async () => {
      await createDoomedUserWithEverything()
      await db.user.update({ where: { id: DOOMED_ID }, data: { isSystemAdmin: true } })

      const { status } = await deleteOwnAccount(DOOMED_ID)

      expect(status).toBe(200)
      expect(await db.user.count({ where: { isSystemAdmin: true, id: ADMIN_ID } })).toBe(1)
    })

    it('never lets two administrators who leave at the same moment both go', async () => {
      // Each sees the other as "the administrator that remains". Only one may leave.
      await db.user.createMany({
        data: [
          {
            id: DOOMED_ID,
            username: DOOMED_USERNAME,
            name: 'Admin One',
            passwordHash: 'x',
            isSystemAdmin: true,
          },
          {
            id: ADMIN_ID,
            username: `${PREFIX}-admin`,
            name: 'Admin Two',
            passwordHash: 'x',
            isSystemAdmin: true,
          },
        ],
      })

      // requireAuth is mocked per call, so each request acts as its own user
      const { requireAuth } = await import('@/lib/auth-helpers')
      vi.mocked(requireAuth)
        .mockResolvedValueOnce({ id: DOOMED_ID } as never)
        .mockResolvedValueOnce({ id: ADMIN_ID } as never)
      // Hold both rows until both requests have gone as far as they can, so
      // the two deletions really do overlap: each has read the other as still
      // present before either can delete.
      const responses = await db.$transaction(async (tx) => {
        await tx.$queryRaw`
            SELECT "id" FROM "User" WHERE "id" IN (${DOOMED_ID}, ${ADMIN_ID}) FOR UPDATE`
        const pending = Promise.all([
          DELETE_ACCOUNT(selfDeleteRequest()),
          DELETE_ACCOUNT(selfDeleteRequest()),
        ])
        await waitForBlockedSessions(2)
        return { pending }
      }, HELD)

      const statuses = (await responses.pending).map((response) => response.status)
      expect(statuses.sort()).toEqual([200, 400])
      expect(await db.user.count({ where: { id: { in: [DOOMED_ID, ADMIN_ID] } } })).toBe(1)
    }, 60_000)

    it('answers 404 when an administrator deletes a user who does not exist', async () => {
      await createDoomedUserWithEverything()

      const { status, body } = await deleteAsAdmin(`${PREFIX}-nobody`)

      expect(status).toBe(404)
      expect(body).toEqual({ error: 'User not found' })
      expect(received).toEqual([])
    })
  })
})
