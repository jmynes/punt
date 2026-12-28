/**
 * Races that concurrent requests rarely hit by chance, forced here: the test
 * lets a handler run its "is the row already there?" read, then commits the
 * conflicting row on another connection before the handler's insert.
 *
 * Real handlers and the real test database. `@/lib/db` is wrapped so a test
 * can run a step right after a named query (also inside transactions).
 */

import { createHash } from 'node:crypto'
import { readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { hashSync } from 'bcryptjs'
import sharp from 'sharp'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface Interleave {
  /** "<model>.<method>", e.g. "user.findMany" */
  query: string
  when?: (args: unknown) => boolean
  /**
   * Runs once: after the matching query returned and before the handler
   * continues, or (`before`) just before the matching query is sent
   */
  then: () => Promise<unknown>
  before?: boolean
}

const { interleave, session } = vi.hoisted(() => ({
  interleave: { next: null as Interleave | null, fired: 0 },
  session: { userId: 'interleave-actor' },
}))

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>()

  // biome-ignore lint/suspicious/noExplicitAny: wraps the Prisma client generically
  const wrapClient = (client: any): any =>
    new Proxy(client, {
      get(target, property) {
        const value = target[property]
        if (property === '$transaction') {
          // biome-ignore lint/suspicious/noExplicitAny: forwards Prisma's overloads
          return (input: any, ...rest: any[]) =>
            typeof input === 'function'
              ? // biome-ignore lint/suspicious/noExplicitAny: transaction client
                target.$transaction((tx: any) => input(wrapClient(tx)), ...rest)
              : target.$transaction(input, ...rest)
        }
        if (typeof property !== 'string' || property.startsWith('$') || !value) return value
        if (typeof value !== 'object') return value
        // A model delegate (db.user, tx.ticketSprintHistory, ...)
        return new Proxy(value, {
          get(delegate, method) {
            const original = delegate[method]
            const pending = interleave.next
            if (
              typeof original !== 'function' ||
              pending?.query !== `${property}.${String(method)}`
            )
              return original
            // biome-ignore lint/suspicious/noExplicitAny: forwards Prisma's arguments
            return (args: any) => {
              if (pending.when && !pending.when(args)) return original.call(delegate, args)
              return (async () => {
                const fire = async () => {
                  if (interleave.next !== pending) return
                  interleave.next = null
                  interleave.fired++
                  await pending.then()
                }
                if (pending.before) await fire()
                const result = await original.call(delegate, args)
                await fire()
                return result
              })()
            }
          },
        })
      },
    })

  return { ...actual, db: wrapClient(actual.db), realDb: actual.db }
})

const ACTOR_ID = 'interleave-actor'
const ADMIN_2 = 'interleave-admin-2'
const USER_A = 'interleave-user-a'
const USER_B = 'interleave-user-b'
const NEW_ADMIN = 'interleave-new-admin'
/** Signs in as itself in the "deleted before the write" tests, and is deleted there */
const VICTIM = 'interleave-victim'
const USER_IDS = [ACTOR_ID, ADMIN_2, USER_A, USER_B, VICTIM]
const PASSWORD = 'Interleave-Password-1'
const PROJECT_ID = 'interleave-project'
const PROJECT_KEY = 'ILEAVE'
const NEW_KEY = 'ILNEW'
const ADMIN_ROLE = 'interleave-role-admin'
const COLUMN = 'interleave-column'
const TICKET = 'interleave-ticket'
const SPRINT = 'interleave-sprint'
const NEXT_SPRINT = 'interleave-sprint-next'

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: session.userId } })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetAt: new Date(),
    // The password confirmation gives its slot back when the password is right
    refund: async () => {},
  })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))

import * as dbModule from '@/lib/db'
import { PATCH as ADMIN_USER_PATCH } from '../admin/users/[username]/route'
import { POST as ADMIN_USER_CREATE } from '../admin/users/route'
import { POST as VERIFY_EMAIL } from '../auth/verify-email/route'
import { DELETE as ACCOUNT_DELETE } from '../me/account/route'
import { DELETE as AVATAR_DELETE, POST as AVATAR_POST } from '../me/avatar/route'
import { PATCH as EMAIL_PATCH } from '../me/email/route'
import { PATCH as PASSWORD_PATCH } from '../me/password/route'
import { PATCH as PROFILE_PATCH } from '../me/route'
import { PATCH as REPOSITORY_PATCH } from '../projects/[projectId]/repository/route'
import { DELETE as PROJECT_DELETE, PATCH as PROJECT_PATCH } from '../projects/[projectId]/route'
import { POST as SPRINT_COMPLETE } from '../projects/[projectId]/sprints/[sprintId]/complete/route'
import { POST as SPRINT_START } from '../projects/[projectId]/sprints/[sprintId]/start/route'
import { PATCH as TICKET_PATCH } from '../projects/[projectId]/tickets/[ticketId]/route'
import { POST as PROJECT_CREATE } from '../projects/route'

/** The unwrapped client: the "other request" that commits in between */
const other = (dbModule as unknown as { realDb: typeof dbModule.db }).realDb

type Result = { status: number; body: Record<string, unknown> }

function jsonRequest(method: string, body?: unknown) {
  return new Request('http://localhost/api/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json().catch(() => ({})) }
}

function projectParams<T extends Record<string, string>>(extra?: T) {
  return {
    params: Promise.resolve({ projectId: PROJECT_KEY, ...extra } as { projectId: string } & T),
  }
}

/** After the next `query` (matching `when`), run `then` before the handler continues. */
function afterQuery(query: string, then: () => Promise<unknown>, when?: Interleave['when']) {
  interleave.next = { query, then, when }
  interleave.fired = 0
}

/** Run `then` just before the next `query` is sent. */
function beforeQuery(query: string, then: () => Promise<unknown>) {
  interleave.next = { query, then, before: true }
  interleave.fired = 0
}

async function removeProjects() {
  await other.project.deleteMany({
    where: { OR: [{ id: PROJECT_ID }, { key: { in: [PROJECT_KEY, NEW_KEY] } }] },
  })
}

async function cleanup() {
  await removeProjects()
  await other.user.deleteMany({
    where: { OR: [{ id: { in: USER_IDS } }, { username: NEW_ADMIN }] },
  })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('a conflicting row committed between a check and its insert', () => {
  beforeAll(async () => {
    await cleanup()
    const passwordHash = hashSync(PASSWORD, 4)
    await other.user.createMany({
      data: [
        { id: ACTOR_ID, username: ACTOR_ID, name: 'Actor', passwordHash, isSystemAdmin: true },
        { id: ADMIN_2, username: ADMIN_2, name: 'Admin 2', passwordHash, isSystemAdmin: true },
        { id: USER_A, username: USER_A, name: 'User A', passwordHash },
        { id: USER_B, username: USER_B, name: 'User B', passwordHash },
      ],
    })
  })

  beforeEach(async () => {
    interleave.next = null
    interleave.fired = 0
    session.userId = ACTOR_ID
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await removeProjects()
    await other.user.deleteMany({ where: { username: NEW_ADMIN } })
    await other.user.updateMany({
      where: { id: { in: [USER_A, USER_B] } },
      data: { email: null, isSystemAdmin: false },
    })
    await other.emailVerificationToken.deleteMany({ where: { userId: { in: USER_IDS } } })
    await other.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Interleave',
        key: PROJECT_KEY,
        columns: { create: [{ id: COLUMN, name: 'To Do', order: 0 }] },
        roles: {
          create: [
            { id: 'interleave-role-owner', name: 'Owner', isDefault: true, position: 0 },
            { id: ADMIN_ROLE, name: 'Admin', isDefault: true, position: 1 },
            { id: 'interleave-role-member', name: 'Member', isDefault: true, position: 2 },
          ],
        },
        sprints: {
          create: [
            { id: SPRINT, name: 'Sprint 1', number: 1, status: 'planning' },
            { id: NEXT_SPRINT, name: 'Sprint 2', number: 2, status: 'planning' },
          ],
        },
        tickets: {
          create: [{ id: TICKET, number: 1, title: 'One', order: 0, columnId: COLUMN }],
        },
        members: {
          create: [{ userId: ACTOR_ID, roleId: 'interleave-role-owner' }],
        },
      },
    })
  })

  afterAll(cleanup)

  describe('project memberships of system admins', () => {
    it('POST /api/projects: an admin is added to the new project by another request', async () => {
      // The route lists the other system admins, then adds each to the project
      afterQuery('user.findMany', async () => {
        const project = await other.project.findUniqueOrThrow({
          where: { key: NEW_KEY },
          select: { id: true, roles: { where: { name: 'Admin' }, select: { id: true } } },
        })
        await other.projectMember.create({
          data: { userId: ADMIN_2, projectId: project.id, roleId: project.roles[0].id },
        })
      })

      const result = await PROJECT_CREATE(
        jsonRequest('POST', { name: 'New', key: NEW_KEY, color: '#123456' }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(201)
      expect(
        await other.projectMember.count({ where: { userId: ADMIN_2, project: { key: NEW_KEY } } }),
      ).toBe(1)
    })

    it('POST /api/admin/users: a new system admin is added to a project by another request', async () => {
      // The route lists every project, then adds the new admin to each
      afterQuery('project.findMany', async () => {
        const user = await other.user.findUniqueOrThrow({ where: { username: NEW_ADMIN } })
        await other.projectMember.create({
          data: { userId: user.id, projectId: PROJECT_ID, roleId: ADMIN_ROLE },
        })
      })

      const result = await ADMIN_USER_CREATE(
        jsonRequest('POST', {
          username: NEW_ADMIN,
          name: 'New admin',
          password: 'Another-Strong-Pass-9',
          isSystemAdmin: true,
          confirmPassword: PASSWORD,
        }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(201)
      expect(
        await other.projectMember.count({
          where: { projectId: PROJECT_ID, user: { username: NEW_ADMIN } },
        }),
      ).toBe(1)
    })

    it('PATCH /api/admin/users/[username]: a promoted user is added to a project by another request', async () => {
      let added = ''
      afterQuery('project.findMany', async () => {
        const membership = await other.projectMember.create({
          data: { userId: USER_A, projectId: PROJECT_ID, roleId: 'interleave-role-member' },
        })
        added = membership.id
      })

      const result = await ADMIN_USER_PATCH(
        jsonRequest('PATCH', { isSystemAdmin: true, confirmPassword: PASSWORD }),
        { params: Promise.resolve({ username: USER_A }) },
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(200)
      expect(result.body.isSystemAdmin).toBe(true)
      // The membership is the other request's, so undoing the promotion must not remove it
      const changes = result.body.membershipChanges as { created: string[] }
      expect(changes.created).not.toContain(added)
      expect(
        await other.projectMember.count({ where: { projectId: PROJECT_ID, userId: USER_A } }),
      ).toBe(1)
    })
  })

  describe('sprint history rows (one per ticket and sprint)', () => {
    const historyRows = (sprintId: string) =>
      other.ticketSprintHistory.count({ where: { ticketId: TICKET, sprintId } })

    it('POST sprint start: a ticket update records the ticket first', async () => {
      await other.ticket.update({ where: { id: TICKET }, data: { sprintId: SPRINT } })
      afterQuery('ticketSprintHistory.findMany', () =>
        other.ticketSprintHistory.create({
          data: { ticketId: TICKET, sprintId: SPRINT, entryType: 'added' },
        }),
      )

      const result = await SPRINT_START(
        jsonRequest('POST', {}),
        projectParams({ sprintId: SPRINT }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(200)
      expect(await historyRows(SPRINT)).toBe(1)
      expect((await other.sprint.findUnique({ where: { id: SPRINT } }))?.status).toBe('active')
    })

    it('POST sprint complete: a carried-over ticket is recorded in the next sprint first', async () => {
      await other.sprint.update({
        where: { id: SPRINT },
        data: { status: 'active', startDate: new Date(), endDate: new Date() },
      })
      await other.ticket.update({ where: { id: TICKET }, data: { sprintId: SPRINT } })
      afterQuery(
        'ticketSprintHistory.findMany',
        () =>
          other.ticketSprintHistory.create({
            data: { ticketId: TICKET, sprintId: NEXT_SPRINT, entryType: 'added' },
          }),
        (args) => (args as { where?: { sprintId?: string } }).where?.sprintId === NEXT_SPRINT,
      )

      const result = await SPRINT_COMPLETE(
        jsonRequest('POST', { action: 'close_to_next', targetSprintId: NEXT_SPRINT }),
        projectParams({ sprintId: SPRINT }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(200)
      expect(await historyRows(NEXT_SPRINT)).toBe(1)
      expect((await other.ticket.findUnique({ where: { id: TICKET } }))?.sprintId).toBe(NEXT_SPRINT)
    })

    it('PATCH ticket: the sprint is started while the ticket is moved into it', async () => {
      afterQuery('ticketSprintHistory.findUnique', () =>
        other.ticketSprintHistory.create({
          data: { ticketId: TICKET, sprintId: SPRINT, entryType: 'added' },
        }),
      )

      const result = await TICKET_PATCH(
        jsonRequest('PATCH', { sprintId: SPRINT }),
        projectParams({ ticketId: TICKET }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result.status).toBe(200)
      expect(await historyRows(SPRINT)).toBe(1)
    })
  })

  it('POST /api/auth/verify-email: the address is taken by another account first', async () => {
    const token = 'interleave-verification-token'
    const email = 'interleave-taken@example.com'
    await other.emailVerificationToken.create({
      data: {
        tokenHash: createHash('sha256').update(token).digest('hex'),
        userId: USER_A,
        email,
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    // The route checks that nobody else has the address, then gives it to the user
    afterQuery(
      'user.findFirst',
      () => other.user.update({ where: { id: USER_B }, data: { email } }),
      (args) =>
        (args as { where?: { email?: { equals?: string } } }).where?.email?.equals === email,
    )

    const result = await VERIFY_EMAIL(jsonRequest('POST', { token })).then(read)

    expect(interleave.fired).toBe(1)
    expect(result).toEqual({ status: 400, body: { error: 'Email address is already in use' } })
    expect((await other.user.findUnique({ where: { id: USER_A } }))?.email).toBeNull()
  })

  // Every route looks its row up before it writes. When the row is deleted in
  // between (an admin deletes the user, the account is deleted twice, the
  // project is deleted while its settings are saved), Prisma's update/delete
  // fails with P2025: the answer is "not found", not a server error.
  describe('the row is deleted just before the write (P2025)', () => {
    const gone = { status: 404, body: { error: 'Not found: this item no longer exists' } }
    const deleteVictim = () => other.user.delete({ where: { id: VICTIM } })

    beforeEach(async () => {
      await other.user.deleteMany({ where: { id: VICTIM } })
      await other.user.create({
        data: {
          id: VICTIM,
          username: VICTIM,
          name: 'Victim',
          passwordHash: hashSync(PASSWORD, 4),
          avatar: null,
        },
      })
      session.userId = VICTIM
    })

    it('PATCH /api/me', async () => {
      beforeQuery('user.update', deleteVictim)

      const result = await PROFILE_PATCH(jsonRequest('PATCH', { name: 'New name' })).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('PATCH /api/me/password', async () => {
      beforeQuery('user.update', deleteVictim)

      const result = await PASSWORD_PATCH(
        jsonRequest('PATCH', { currentPassword: PASSWORD, newPassword: 'Another-Strong-Pass-9' }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('PATCH /api/me/email', async () => {
      beforeQuery('user.update', deleteVictim)

      const result = await EMAIL_PATCH(
        jsonRequest('PATCH', { email: 'interleave-victim@example.com', password: PASSWORD }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('POST /api/me/avatar', async () => {
      const image = await sharp({
        create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 120, b: 200 } },
      })
        .png()
        .toBuffer()
      const file = {
        name: 'avatar.png',
        type: 'image/png',
        size: image.length,
        arrayBuffer: async () =>
          image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength),
      }
      const request = new Request('http://localhost/api/me/avatar', { method: 'POST' })
      vi.spyOn(request, 'formData').mockResolvedValue({
        get: (field: string) => (field === 'avatar' ? file : null),
      } as unknown as FormData)
      beforeQuery('user.update', deleteVictim)

      const result = await AVATAR_POST(request).then(read)

      // The route writes the file before it updates the row, and removes it
      // again when the update fails: nothing may be left of it on disk
      const avatarDir = path.join(process.cwd(), 'public', 'uploads', 'avatars')
      const leftBehind = (await readdir(avatarDir)).filter((name) =>
        name.startsWith(`avatar-${VICTIM}-`),
      )
      for (const name of leftBehind) await unlink(path.join(avatarDir, name))
      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
      expect(leftBehind).toEqual([])
    })

    it('DELETE /api/me/avatar', async () => {
      beforeQuery('user.update', deleteVictim)

      const result = await AVATAR_DELETE(jsonRequest('DELETE')).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('DELETE /api/me/account, sent twice', async () => {
      beforeQuery('user.delete', deleteVictim)

      const result = await ACCOUNT_DELETE(
        jsonRequest('DELETE', { password: PASSWORD, confirmation: 'DELETE MY ACCOUNT' }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('PATCH /api/projects/[projectId]', async () => {
      session.userId = ACTOR_ID
      beforeQuery('project.update', () => other.project.delete({ where: { id: PROJECT_ID } }))

      const result = await PROJECT_PATCH(
        jsonRequest('PATCH', { name: 'Renamed' }),
        projectParams(),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    it('DELETE /api/projects/[projectId], sent twice', async () => {
      session.userId = ACTOR_ID
      beforeQuery('project.delete', () => other.project.delete({ where: { id: PROJECT_ID } }))

      const result = await PROJECT_DELETE(
        jsonRequest('DELETE', { confirmPassword: PASSWORD }),
        projectParams(),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })

    // The same code, another meaning: the ticket is still there, a label
    // picked for it is not. That is a bad request, not a missing ticket.
    it('PATCH ticket: a label picked for the ticket is deleted just before the write', async () => {
      session.userId = ACTOR_ID
      const LABEL = 'interleave-label'
      await other.label.create({
        data: { id: LABEL, name: 'doomed', color: '#123456', projectId: PROJECT_ID },
      })
      beforeQuery('ticket.update', () => other.label.delete({ where: { id: LABEL } }))

      const result = await TICKET_PATCH(
        jsonRequest('PATCH', { title: 'Renamed', labelIds: [LABEL] }),
        projectParams({ ticketId: TICKET }),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual({
        status: 400,
        body: { error: 'One of the selected items no longer exists' },
      })
      expect((await other.ticket.findUnique({ where: { id: TICKET } }))?.title).toBe('One')
    })

    it('PATCH /api/projects/[projectId]/repository', async () => {
      session.userId = ACTOR_ID
      beforeQuery('project.update', () => other.project.delete({ where: { id: PROJECT_ID } }))

      const result = await REPOSITORY_PATCH(
        jsonRequest('PATCH', { defaultBranch: 'main' }),
        projectParams(),
      ).then(read)

      expect(interleave.fired).toBe(1)
      expect(result).toEqual(gone)
    })
  })
})
