/**
 * Integration tests for DELETE /api/admin/users: permanently deleting several
 * users from Admin > Users (PUNT-469). Real test database, real handlers, real
 * password and two-factor checks; only the session is mocked.
 *
 * The page used to check the password once and then send one DELETE per user
 * with the password alone. An admin with two-factor authentication could not
 * delete anybody that way (each request answered "2FA code required"), and a
 * code confirms a single request, so no number of codes could have helped.
 * Now the whole selection travels in one request that is confirmed exactly
 * like a single delete.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', isSystemAdmin: true }))

vi.mock('@/lib/auth-helpers', async () => {
  const { ForbiddenError } = await import('@/lib/api-errors')
  const current = async () => ({
    id: session.userId,
    username: session.userId,
    isSystemAdmin: session.isSystemAdmin,
    isActive: true,
  })
  return {
    requireAuth: vi.fn(current),
    requireSystemAdmin: vi.fn(async () => {
      if (!session.isSystemAdmin) throw new ForbiddenError('System admin access required')
      return current()
    }),
    getSessionBinding: vi.fn(async () => ({
      userId: session.userId,
      sessionId: `session-of-${session.userId}`,
    })),
  }
})

import { DELETE as DELETE_USERS } from '@/app/api/admin/users/route'
import { POST as CONFIRM } from '@/app/api/me/reauth/route'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { RATE_LIMITS } from '@/lib/rate-limit'
import { reauthGrantCookieName } from '@/lib/reauth'
import { encryptTotpSecret, generateTotpSecret, hashRecoveryCodes } from '@/lib/totp'

const PREFIX = 'bulk469-'
const ADMIN = `${PREFIX}admin`
const ADMIN_2FA = `${PREFIX}admin-2fa`
const ADA = `${PREFIX}ada`
const BOB = `${PREFIX}bob`
const CYD = `${PREFIX}cyd`
const PROJECT = `${PREFIX}project`
const PROJECT_KEY = 'BULK469'
const PASSWORD = 'Correct-Horse-469'
const WRONG_PASSWORD = 'Wrong-Horse-469'
const RECOVERY_CODE = 'ABCDE-12345'
/** As `remaining()` lists them (by id) while nobody has been deleted */
const EVERYBODY = [ADA, ADMIN, ADMIN_2FA, BOB, CYD]

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })

type Outcome = { username: string; deleted: boolean; id?: string; error?: string }
type Result = { status: number; body: { results?: Outcome[]; [key: string]: unknown } }

function request(body: unknown, cookie?: string) {
  return new Request('http://localhost:3000/api/admin/users', {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      'X-Tab-Id': 'tab-1',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function send(body: unknown, cookie?: string): Promise<Result> {
  const response = await DELETE_USERS(request(body, cookie))
  return { status: response.status, body: await response.json() }
}

async function remaining(): Promise<string[]> {
  const rows = await db.user.findMany({
    where: { id: { startsWith: PREFIX } },
    select: { id: true },
    orderBy: { id: 'asc' },
  })
  return rows.map((row) => row.id)
}

const reauthCounter = (userId: string) =>
  db.rateLimit.findFirst({ where: { identifier: userId, endpoint: 'auth/reauth' } })

let passwordHash: string
let totpSecret: string
let strangers: string[] = []

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  await db.project.deleteMany({ where: { id: PROJECT } })
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { startsWith: PREFIX } } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  session.userId = ADMIN
  session.isSystemAdmin = true
  await cleanup()
  // Administrators another test file left must not count as "another one who remains"
  const others = await db.user.findMany({
    where: { isSystemAdmin: true, isActive: true },
    select: { id: true },
  })
  strangers = others.map((row) => row.id)
  await db.user.updateMany({ where: { id: { in: strangers } }, data: { isActive: false } })

  passwordHash ??= await bcrypt.hash(PASSWORD, 4)
  totpSecret = generateTotpSecret()
  const person = (id: string, name: string) => ({ id, username: id, name, passwordHash })
  await db.user.createMany({
    data: [
      { ...person(ADMIN, 'Admin'), isSystemAdmin: true },
      {
        ...person(ADMIN_2FA, 'Admin with 2FA'),
        isSystemAdmin: true,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
        totpRecoveryCodes: await hashRecoveryCodes([RECOVERY_CODE]),
      },
      person(ADA, 'Ada'),
      person(BOB, 'Bob'),
      person(CYD, 'Cyd'),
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

describe('DELETE /api/admin/users (bulk permanent delete)', () => {
  it('deletes every user named, with one confirmation', async () => {
    const result = await send({ usernames: [ADA, BOB], confirmPassword: PASSWORD })

    expect(result.status).toBe(200)
    expect(result.body.results).toEqual([
      { username: ADA, deleted: true, id: ADA },
      { username: BOB, deleted: true, id: BOB },
    ])
    expect(await remaining()).toEqual([ADMIN, ADMIN_2FA, CYD])
  })

  it('tells each deleted user’s open tabs to sign out', async () => {
    const emitted: Array<{ userId: string; tabId?: string; changes?: unknown }> = []
    const emit = vi.spyOn(projectEvents, 'emitUserEvent').mockImplementation((event) => {
      emitted.push(event)
    })

    await send({ usernames: [ADA, BOB], confirmPassword: PASSWORD })
    emit.mockRestore()

    expect(emitted).toEqual([
      expect.objectContaining({
        userId: ADA,
        tabId: 'tab-1',
        changes: { sessionInvalidated: true },
      }),
      expect.objectContaining({ userId: BOB, changes: { sessionInvalidated: true } }),
    ])
  })

  describe('is confirmed like a single delete', () => {
    it('refuses without a password and deletes nobody', async () => {
      const result = await send({ usernames: [ADA, BOB] })

      expect(result).toMatchObject({ status: 400, body: { reauthRequired: true } })
      expect(await remaining()).toEqual(EVERYBODY)
    })

    it('refuses a wrong password, counts it, and deletes nobody', async () => {
      const result = await send({ usernames: [ADA, BOB], confirmPassword: WRONG_PASSWORD })

      expect(result).toMatchObject({ status: 401, body: { error: 'Invalid password' } })
      expect(await remaining()).toEqual(EVERYBODY)
      expect(await reauthCounter(ADMIN)).toMatchObject({ count: 1 })
    })

    it('is not covered by a recent confirmation (the admin-users grant)', async () => {
      const confirmed = await CONFIRM(
        new Request('http://localhost:3000/api/me/reauth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ purpose: 'admin-users', password: PASSWORD }),
        }),
      )
      expect(confirmed.status).toBe(200)
      const cookie = (confirmed.headers.get('set-cookie') ?? '').split(';')[0]
      expect(cookie.startsWith(`${reauthGrantCookieName('admin-users')}=`)).toBe(true)

      const result = await send({ usernames: [ADA] }, cookie)

      expect(result).toMatchObject({ status: 400, body: { reauthRequired: true } })
      expect(await remaining()).toContain(ADA)
    })

    it('stops after too many wrong passwords, also for the right one', async () => {
      for (let attempt = 0; attempt < RATE_LIMITS['auth/reauth'].limit; attempt++) {
        await send({ usernames: [ADA], confirmPassword: WRONG_PASSWORD })
      }

      const result = await send({ usernames: [ADA], confirmPassword: PASSWORD })

      expect(result.status).toBe(429)
      expect(await remaining()).toContain(ADA)
    })
  })

  describe('by an administrator with two-factor authentication', () => {
    beforeEach(() => {
      session.userId = ADMIN_2FA
    })

    it('asks for a code when only the password is given, and deletes nobody', async () => {
      const result = await send({ usernames: [ADA, BOB], confirmPassword: PASSWORD })

      expect(result).toMatchObject({ status: 401, body: { requires2fa: true } })
      expect(await remaining()).toEqual(EVERYBODY)
    })

    it('refuses a wrong code and deletes nobody', async () => {
      const result = await send({
        usernames: [ADA, BOB],
        confirmPassword: PASSWORD,
        totpCode: '000000',
      })

      expect(result.status).toBe(401)
      expect(await remaining()).toEqual(EVERYBODY)
      expect(await reauthCounter(ADMIN_2FA)).toMatchObject({ count: 1 })
    })

    it('deletes all of them with the password and ONE code', async () => {
      const result = await send({
        usernames: [ADA, BOB, CYD],
        confirmPassword: PASSWORD,
        totpCode: generateSync({ secret: totpSecret }),
      })

      expect(result.status).toBe(200)
      expect(result.body.results?.map((entry) => entry.deleted)).toEqual([true, true, true])
      expect(await remaining()).toEqual([ADMIN, ADMIN_2FA])
    })

    it('does not accept the same code for a second request', async () => {
      const totpCode = generateSync({ secret: totpSecret })
      await send({ usernames: [ADA], confirmPassword: PASSWORD, totpCode })

      const again = await send({ usernames: [BOB], confirmPassword: PASSWORD, totpCode })

      expect(again.status).toBe(401)
      expect(await remaining()).toEqual([ADMIN, ADMIN_2FA, BOB, CYD])
    })

    it('accepts a recovery code in place of the code', async () => {
      const result = await send({
        usernames: [ADA, BOB],
        confirmPassword: PASSWORD,
        totpCode: RECOVERY_CODE,
        isRecoveryCode: true,
      })

      expect(result.status).toBe(200)
      expect(await remaining()).toEqual([ADMIN, ADMIN_2FA, CYD])
    })
  })

  describe('says what happened to each user', () => {
    it('deletes the ones it can and gives the reason for the others', async () => {
      // Bob is the only owner of a project that Cyd is a member of
      await db.project.create({
        data: {
          id: PROJECT,
          name: 'Bulk',
          key: PROJECT_KEY,
          roles: {
            create: [
              { id: `${PREFIX}owner`, name: 'Owner' },
              { id: `${PREFIX}member`, name: 'Member' },
            ],
          },
          members: {
            create: [
              { userId: BOB, roleId: `${PREFIX}owner` },
              { userId: CYD, roleId: `${PREFIX}member` },
            ],
          },
        },
      })

      const result = await send({
        usernames: [ADA, BOB, `${PREFIX}nobody`, CYD],
        confirmPassword: PASSWORD,
      })

      expect(result.status).toBe(200)
      expect(result.body.results).toEqual([
        { username: ADA, deleted: true, id: ADA },
        {
          username: BOB,
          deleted: false,
          error: `This user is the only owner of project ${PROJECT_KEY}. Make another member an owner or delete the project first.`,
          projectKeys: [PROJECT_KEY],
        },
        { username: `${PREFIX}nobody`, deleted: false, error: 'User not found' },
        { username: CYD, deleted: true, id: CYD },
      ])
      expect(await remaining()).toEqual([ADMIN, ADMIN_2FA, BOB])
      expect(await db.project.count({ where: { id: PROJECT } })).toBe(1)
    })

    it('never deletes the last administrator, and takes the acting admin last', async () => {
      // The acting admin first in the list: still the other one is deleted,
      // and the admin who asked is the one who stays
      const result = await send({ usernames: [ADMIN, ADMIN_2FA], confirmPassword: PASSWORD })

      expect(result.status).toBe(200)
      expect(result.body.results).toEqual([
        {
          username: ADMIN,
          deleted: false,
          error: 'Cannot delete the only system administrator account',
        },
        { username: ADMIN_2FA, deleted: true, id: ADMIN_2FA },
      ])
      expect(await remaining()).toEqual([ADA, ADMIN, BOB, CYD])
    })

    it('finds users whatever the case, once each, and treats "_" as a character', async () => {
      await db.user.createMany({
        data: [
          { id: `${PREFIX}a_b`, username: `${PREFIX}a_b`, name: 'Underscore' },
          { id: `${PREFIX}axb`, username: `${PREFIX}axb`, name: 'Lookalike' },
        ],
      })

      const result = await send({
        usernames: [ADA.toUpperCase(), ADA, `${PREFIX}a_b`],
        confirmPassword: PASSWORD,
      })

      expect(result.body.results).toEqual([
        { username: ADA, deleted: true, id: ADA },
        { username: `${PREFIX}a_b`, deleted: true, id: `${PREFIX}a_b` },
      ])
      // The name with a wildcard in it did not take its lookalike with it
      expect(await remaining()).toContain(`${PREFIX}axb`)
    })
  })

  describe('refuses a request it cannot act on', () => {
    it.each([
      ['no body', ''],
      ['no users', { usernames: [], confirmPassword: PASSWORD }],
      ['usernames that are not text', { usernames: [1, null], confirmPassword: PASSWORD }],
      [
        'more users than one request may name',
        { usernames: Array.from({ length: 101 }, (_, i) => `u${i}`), confirmPassword: PASSWORD },
      ],
    ])('%s: 400, nobody deleted', async (_, body) => {
      const result = await send(body)

      expect(result.status).toBe(400)
      expect(await remaining()).toEqual(EVERYBODY)
    })

    it('from somebody who is not a system administrator: 403', async () => {
      session.userId = ADA
      session.isSystemAdmin = false

      const result = await send({ usernames: [BOB], confirmPassword: PASSWORD })

      expect(result.status).toBe(403)
      expect(await remaining()).toContain(BOB)
    })
  })
})
