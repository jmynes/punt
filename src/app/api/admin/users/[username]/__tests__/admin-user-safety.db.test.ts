/**
 * Integration tests for the admin user routes (real test database, real
 * handlers, real password check; only the session is mocked):
 *
 * - There is always an active system administrator left, also when two
 *   requests that each take one away arrive at the same moment (PUNT-465).
 * - Changing another user's email address needs the admin's password
 *   (PUNT-469).
 * - "Reset rate limits" clears the limits kept under the user's id as well as
 *   those kept under the username (PUNT-469).
 */

import type { AsyncLocalStorage } from 'node:async_hooks'
import bcrypt from 'bcryptjs'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ store: null as AsyncLocalStorage<string> | null }))

vi.mock('@/lib/auth-helpers', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const store = new AsyncLocalStorage<string>()
  session.store = store
  const current = async () => ({
    id: store.getStore() ?? '',
    username: store.getStore() ?? '',
    isSystemAdmin: true,
    isActive: true,
  })
  return {
    requireAuth: vi.fn(current),
    requireSystemAdmin: vi.fn(current),
    getSessionBinding: vi.fn(async () => {
      const id = store.getStore()
      return id ? { userId: id, sessionId: `session-of-${id}` } : null
    }),
  }
})

import { DELETE as RESET_RATE_LIMITS } from '@/app/api/admin/users/[username]/rate-limits/route'
import { DELETE as DELETE_USER, PATCH as UPDATE_USER } from '@/app/api/admin/users/[username]/route'
import { PATCH as CHANGE_PASSWORD } from '@/app/api/me/password/route'
import { POST as CONFIRM } from '@/app/api/me/reauth/route'
import { db } from '@/lib/db'
import { RATE_LIMITS } from '@/lib/rate-limit'
import { reauthGrantCookieName } from '@/lib/reauth'

const PREFIX = 'safe465-'
const ADMIN_A = `${PREFIX}admin-a`
const ADMIN_B = `${PREFIX}admin-b`
const MEMBER = `${PREFIX}member`
/** Differs from the id, as it does for real users (and in case, from how it is asked for) */
const MEMBER_USERNAME = `${PREFIX}Member-Name`
const PASSWORD = 'Correct-Horse-465'
const WRONG_PASSWORD = 'Wrong-Horse-465'

// Each test makes a few dozen round trips to a database that other test runs may share
vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

type Result = { status: number; body: Record<string, unknown> }

function as<T>(userId: string, task: () => Promise<T>): Promise<T> {
  if (!session.store) throw new Error('the auth helpers were not mocked')
  return session.store.run(userId, task)
}

function request(
  method: string,
  body?: unknown,
  cookie?: string,
  url = 'http://localhost:3000/api/x',
) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const params = (username: string) => ({ params: Promise.resolve({ username }) })

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json() }
}

function patch(actor: string, username: string, body: Record<string, unknown>, cookie?: string) {
  return as(actor, async () =>
    read(await UPDATE_USER(request('PATCH', body, cookie), params(username))),
  )
}

function remove(actor: string, username: string, permanent: boolean) {
  return as(actor, async () =>
    read(
      await DELETE_USER(
        request(
          'DELETE',
          { confirmPassword: PASSWORD },
          undefined,
          `http://localhost:3000/api/x${permanent ? '?permanent=true' : ''}`,
        ),
        params(username),
      ),
    ),
  )
}

async function activeAdmins(): Promise<string[]> {
  const rows = await db.user.findMany({
    where: { isSystemAdmin: true, isActive: true, id: { startsWith: PREFIX } },
    select: { id: true },
    orderBy: { id: 'asc' },
  })
  return rows.map((row) => row.id)
}

/** Resolves once `count` database sessions are waiting for a lock. */
async function waitForBlockedSessions(count: number) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (waiting >= count) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${count} requests to reach the held rows`)
}

const HELD = { timeout: 30_000, maxWait: 30_000 }

/**
 * Start `requests` while both administrators' rows are held, and let go once
 * every request has gone as far as it can: each has then made its own checks
 * against the administrators as they were, before either could change anything.
 */
async function overlapping(requests: Array<() => Promise<Result>>): Promise<Result[]> {
  const held = await db.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT "id" FROM "User" WHERE "id" IN (${ADMIN_A}, ${ADMIN_B}) ORDER BY "id" FOR UPDATE`
    const pending = Promise.all(requests.map((send) => send()))
    await waitForBlockedSessions(requests.length)
    return { pending }
  }, HELD)
  return held.pending
}

let passwordHash: string
// Administrators that another test file left behind must not count as
// "another administrator who remains"
let strangers: string[] = []

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { startsWith: PREFIX } } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  const others = await db.user.findMany({
    where: { isSystemAdmin: true, isActive: true },
    select: { id: true },
  })
  strangers = others.map((row) => row.id)
  await db.user.updateMany({ where: { id: { in: strangers } }, data: { isActive: false } })

  passwordHash ??= await bcrypt.hash(PASSWORD, 4)
  await db.user.createMany({
    data: [
      { id: ADMIN_A, username: ADMIN_A, name: 'Admin A', passwordHash, isSystemAdmin: true },
      { id: ADMIN_B, username: ADMIN_B, name: 'Admin B', passwordHash, isSystemAdmin: true },
      {
        id: MEMBER,
        username: MEMBER_USERNAME,
        name: 'Member',
        passwordHash,
        email: `${PREFIX}member@example.com`,
      },
    ],
  })

  return async () => {
    await db.user.updateMany({ where: { id: { in: strangers } }, data: { isActive: true } })
  }
})

afterAll(async () => {
  await cleanup()
  vi.unstubAllEnvs()
})

describe('there is always an active system administrator', () => {
  const demote = { isSystemAdmin: false, confirmPassword: PASSWORD }
  const disable = { isActive: false, confirmPassword: PASSWORD }

  it.each([
    {
      what: 'two administrators remove each other’s admin flag',
      requests: [() => patch(ADMIN_A, ADMIN_B, demote), () => patch(ADMIN_B, ADMIN_A, demote)],
    },
    {
      what: 'two administrators disable each other',
      requests: [() => patch(ADMIN_A, ADMIN_B, disable), () => patch(ADMIN_B, ADMIN_A, disable)],
    },
    {
      what: 'one removes the other’s admin flag while the other disables them',
      requests: [() => patch(ADMIN_A, ADMIN_B, demote), () => patch(ADMIN_B, ADMIN_A, disable)],
    },
    {
      what: 'both give up their own admin flag',
      requests: [() => patch(ADMIN_A, ADMIN_A, demote), () => patch(ADMIN_B, ADMIN_B, demote)],
    },
    {
      what: 'one is demoted while the other is permanently deleted',
      requests: [() => patch(ADMIN_A, ADMIN_B, demote), () => remove(ADMIN_B, ADMIN_A, true)],
    },
    {
      what: 'one is disabled while the other deletes their own account',
      requests: [() => patch(ADMIN_A, ADMIN_B, disable), () => remove(ADMIN_A, ADMIN_A, true)],
    },
    {
      what: 'two administrators disable each other with DELETE (soft delete)',
      requests: [() => remove(ADMIN_A, ADMIN_B, false), () => remove(ADMIN_B, ADMIN_A, false)],
    },
  ])('when $what at the same moment, only one goes through', async ({ requests }) => {
    const results = await overlapping(requests)

    expect(results.map((result) => result.status).sort()).toEqual([200, 400])
    const refused = results.find((result) => result.status === 400)
    expect(refused?.body.error).toMatch(/last system administrator|only system administrator/)
    expect(await activeAdmins()).toHaveLength(1)
  })

  it('holds for concurrent requests that are not staged, round after round', async () => {
    for (let round = 0; round < 8; round++) {
      await db.user.updateMany({
        where: { id: { in: [ADMIN_A, ADMIN_B] } },
        data: { isSystemAdmin: true, isActive: true },
      })

      const results = await Promise.all([
        patch(ADMIN_A, ADMIN_B, demote),
        patch(ADMIN_B, ADMIN_A, demote),
      ])

      expect(results.map((result) => result.status).sort(), `round ${round}`).toEqual([200, 400])
      expect(await activeAdmins(), `round ${round}`).toHaveLength(1)
    }
  })

  it('still refuses the last administrator outright, and lets one of two go', async () => {
    expect((await patch(ADMIN_A, ADMIN_B, demote)).status).toBe(200)
    expect(await patch(ADMIN_A, ADMIN_A, demote)).toEqual({
      status: 400,
      body: { error: 'Cannot remove or disable the last system administrator' },
    })
    expect(await patch(ADMIN_A, ADMIN_A, disable)).toEqual({
      status: 400,
      body: { error: 'Cannot remove or disable the last system administrator' },
    })
    expect(await remove(ADMIN_A, ADMIN_A, false)).toEqual({
      status: 400,
      body: { error: 'Cannot delete the only system administrator account' },
    })
    expect(await activeAdmins()).toEqual([ADMIN_A])
  })

  it('does not count a disabled administrator, and lets an inactive one be demoted', async () => {
    await db.user.update({ where: { id: ADMIN_B }, data: { isActive: false } })

    expect((await patch(ADMIN_A, ADMIN_B, demote)).status).toBe(200)
    expect((await patch(ADMIN_A, ADMIN_A, demote)).status).toBe(400)
    // Ordinary users are disabled and enabled as before
    expect((await patch(ADMIN_A, MEMBER_USERNAME, disable)).status).toBe(200)
    expect((await db.user.findUniqueOrThrow({ where: { id: MEMBER } })).isActive).toBe(false)
  })
})

describe('changing another user’s email address', () => {
  const NEW_EMAIL = `${PREFIX}taken-over@example.com`
  const email = async () => (await db.user.findUniqueOrThrow({ where: { id: MEMBER } })).email

  it('is refused without the admin’s password', async () => {
    const result = await patch(ADMIN_A, MEMBER_USERNAME, { email: NEW_EMAIL })

    expect(result).toEqual({
      status: 400,
      body: { error: 'Password is required to confirm this action', reauthRequired: true },
    })
    expect(await email()).toBe(`${PREFIX}member@example.com`)
  })

  it('is refused with a wrong password, which counts as a failed confirmation', async () => {
    const result = await patch(ADMIN_A, MEMBER_USERNAME, {
      email: NEW_EMAIL,
      confirmPassword: WRONG_PASSWORD,
    })

    expect(result).toEqual({ status: 401, body: { error: 'Invalid password' } })
    expect(await email()).toBe(`${PREFIX}member@example.com`)
    expect(
      await db.rateLimit.findMany({ where: { identifier: ADMIN_A, endpoint: 'auth/reauth' } }),
    ).toMatchObject([{ count: 1 }])
  })

  it('goes through with the right password', async () => {
    const result = await patch(ADMIN_A, MEMBER_USERNAME, {
      email: NEW_EMAIL,
      confirmPassword: PASSWORD,
    })

    expect(result.status).toBe(200)
    expect(await email()).toBe(NEW_EMAIL)
  })

  it('is not covered by a grant: the password is needed in the request itself', async () => {
    const confirmation = await as(ADMIN_A, () =>
      CONFIRM(request('POST', { purpose: 'admin-users', password: PASSWORD })),
    )
    expect(confirmation.status).toBe(200)
    const name = reauthGrantCookieName('admin-users')
    const value = confirmation.headers.get('set-cookie')?.match(/=([^;]*)/)?.[1]
    const cookie = `${name}=${value}`

    // The grant is good for what it was made for...
    expect((await patch(ADMIN_A, MEMBER_USERNAME, { isActive: false }, cookie)).status).toBe(200)
    // ...and not for an email change, alone or slipped in with such a change
    expect((await patch(ADMIN_A, MEMBER_USERNAME, { email: NEW_EMAIL }, cookie)).status).toBe(400)
    expect(
      (await patch(ADMIN_A, MEMBER_USERNAME, { email: NEW_EMAIL, isActive: true }, cookie)).status,
    ).toBe(400)
    expect(await email()).toBe(`${PREFIX}member@example.com`)
    expect((await db.user.findUniqueOrThrow({ where: { id: MEMBER } })).isActive).toBe(false)
  })

  it('leaves a name change, and an unchanged address, unconfirmed', async () => {
    const result = await patch(ADMIN_A, MEMBER_USERNAME, {
      name: 'Renamed',
      email: `${PREFIX}member@example.com`,
    })

    expect(result.status).toBe(200)
    expect(result.body.name).toBe('Renamed')
  })
})

describe('DELETE /api/admin/users/[username]/rate-limits', () => {
  it('lets a user who tripped the confirmation limit confirm again', async () => {
    const attempt = (currentPassword: string) =>
      as(MEMBER, async () =>
        read(
          await CHANGE_PASSWORD(
            request('PATCH', { currentPassword, newPassword: 'A-Brand-New-Password-465' }),
          ),
        ),
      )
    // me/password has a limit of its own, of the same size: both are tripped
    for (let i = 0; i < RATE_LIMITS['auth/reauth'].limit; i++) {
      expect((await attempt(WRONG_PASSWORD)).status).toBe(401)
    }
    expect((await attempt(PASSWORD)).status).toBe(429)

    const reset = await as(ADMIN_A, async () =>
      read(await RESET_RATE_LIMITS(request('DELETE'), params(MEMBER_USERNAME))),
    )

    expect(reset.status).toBe(200)
    expect(reset.body.deleted).toBeGreaterThanOrEqual(2)
    expect(await db.rateLimit.count({ where: { identifier: MEMBER } })).toBe(0)
    expect((await attempt(PASSWORD)).status).toBe(200)
  })

  it('clears the counters under the user’s id and username, and nobody else’s', async () => {
    const windowStart = new Date()
    await db.rateLimit.createMany({
      data: [
        { identifier: MEMBER, endpoint: 'auth/reauth', count: 5, windowStart },
        { identifier: MEMBER, endpoint: 'me/2fa', count: 5, windowStart },
        { identifier: MEMBER_USERNAME, endpoint: 'auth/login', count: 10, windowStart },
        { identifier: MEMBER_USERNAME, endpoint: 'auth/2fa', count: 5, windowStart },
        { identifier: ADMIN_B, endpoint: 'auth/reauth', count: 5, windowStart },
        { identifier: ADMIN_B, endpoint: 'auth/login', count: 3, windowStart },
      ],
    })

    const reset = await as(ADMIN_A, async () =>
      read(await RESET_RATE_LIMITS(request('DELETE'), params(MEMBER_USERNAME.toLowerCase()))),
    )

    expect(reset).toEqual({ status: 200, body: { success: true, deleted: 4 } })
    const left = await db.rateLimit.findMany({
      where: { identifier: { startsWith: PREFIX } },
      orderBy: { endpoint: 'asc' },
    })
    expect(left.map((row) => `${row.identifier} ${row.endpoint}`)).toEqual([
      `${ADMIN_B} auth/login`,
      `${ADMIN_B} auth/reauth`,
    ])
  })
})
