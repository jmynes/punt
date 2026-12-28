/**
 * Races that concurrent requests rarely hit by chance, forced here: the test
 * lets a handler run its "is the row already there?" read, then commits the
 * conflicting row on another connection before the handler's insert.
 *
 * Real handlers and the real test database. `@/lib/db` is wrapped so a test
 * can run a step right after a named query (also inside transactions).
 */

import { createHash } from 'node:crypto'
import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface Interleave {
  /** "<model>.<method>", e.g. "user.findMany" */
  query: string
  when?: (args: unknown) => boolean
  /** Runs once, after the matching query returned and before the handler continues */
  then: () => Promise<unknown>
}

const { interleave } = vi.hoisted(() => ({
  interleave: { next: null as Interleave | null, fired: 0 },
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
                const result = await original.call(delegate, args)
                if (interleave.next === pending) {
                  interleave.next = null
                  interleave.fired++
                  await pending.then()
                }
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
const USER_IDS = [ACTOR_ID, ADMIN_2, USER_A, USER_B]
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
  auth: vi.fn(async () => ({ user: { id: 'interleave-actor' } })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 99, resetAt: new Date() })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))

import * as dbModule from '@/lib/db'
import { PATCH as ADMIN_USER_PATCH } from '../admin/users/[username]/route'
import { POST as ADMIN_USER_CREATE } from '../admin/users/route'
import { POST as VERIFY_EMAIL } from '../auth/verify-email/route'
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
      'user.findUnique',
      () => other.user.update({ where: { id: USER_B }, data: { email } }),
      (args) => (args as { where?: { email?: string } }).where?.email === email,
    )

    const result = await VERIFY_EMAIL(jsonRequest('POST', { token })).then(read)

    expect(interleave.fired).toBe(1)
    expect(result).toEqual({ status: 400, body: { error: 'Email address is already in use' } })
    expect((await other.user.findUnique({ where: { id: USER_A } }))?.email).toBeNull()
  })
})
