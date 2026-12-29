/**
 * Integration tests proving that every rate-limited route actually trips its
 * limit (real test database and real limiter; only the session is mocked).
 *
 * Each route is called `limit + 2` times; the first `limit` calls must get the
 * route's normal answer and the rest must get 429.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { RATE_LIMITS, type RateLimitEndpoint } from '@/lib/rate-limit'
import { updateSystemSettingsRow } from '@/lib/system-settings'
import { encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

const USER_ID = 'rl-routes-user'
const OTHER_USER_ID = 'rl-routes-other-user'
const ADMIN_ID = 'rl-routes-admin'
const TOTP_USER_ID = 'rl-routes-totp-user'
const PROJECT_KEY = 'RLROUTES'
const PASSWORD = 'CorrectHorse12345'
const WRONG_PASSWORD = 'wrong-password'

const session = vi.hoisted(() => ({
  user: null as { id: string; isSystemAdmin: boolean; isActive: boolean } | null,
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => {
    if (!session.user) throw new Error('Unauthorized')
    return session.user
  }),
  requireSystemAdmin: vi.fn(async () => {
    if (!session.user) throw new Error('Unauthorized')
    if (!session.user.isSystemAdmin) throw new Error('Forbidden: System admin required')
    return session.user
  }),
  getSessionBinding: vi.fn(async () => null),
}))

import { POST as ADMIN_EMAIL_TEST } from '@/app/api/admin/settings/email/test/route'
import { POST as ADMIN_CREATE_USER } from '@/app/api/admin/users/route'
import { POST as LOGIN_2FA_VERIFY } from '@/app/api/auth/2fa/verify/route'
import { POST as LOGIN_CHECK } from '@/app/api/auth/check-2fa/route'
import { POST as FORGOT_PASSWORD } from '@/app/api/auth/forgot-password/route'
import { POST as REGISTER } from '@/app/api/auth/register/route'
import { POST as RESET_PASSWORD } from '@/app/api/auth/reset-password/route'
import { POST as SEND_VERIFICATION } from '@/app/api/auth/send-verification/route'
import { POST as VERIFY_EMAIL } from '@/app/api/auth/verify-email/route'
import { POST as ME_2FA_DISABLE } from '@/app/api/me/2fa/disable/route'
import { POST as ME_2FA_REGENERATE } from '@/app/api/me/2fa/recovery-codes/regenerate/route'
import { POST as ME_2FA_VERIFY } from '@/app/api/me/2fa/verify/route'
import { DELETE as DELETE_ACCOUNT } from '@/app/api/me/account/route'
import { PATCH as CHANGE_EMAIL } from '@/app/api/me/email/route'
import { PATCH as CHANGE_PASSWORD } from '@/app/api/me/password/route'
import { POST as CREATE_PROJECT } from '@/app/api/projects/route'

// Every counted request is a committed write. That takes a millisecond or two
// normally, but far longer when the database host is busy.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

/**
 * A request from one "client": the User-Agent is what the fingerprint key
 * hashes. Only routes that do not know the user are limited per client.
 */
function request(method: string, body: unknown, client = 'test-client') {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': client },
    body: JSON.stringify(body),
  })
}

function signInAs(id: string, isSystemAdmin = false) {
  session.user = { id, isSystemAdmin, isActive: true }
}

async function statuses(count: number, send: (i: number) => Promise<Response>) {
  const result: number[] = []
  for (let i = 0; i < count; i++) {
    result.push((await send(i)).status)
  }
  return result
}

/** `limit` normal answers followed by two 429s. */
function trippedAfter(endpoint: RateLimitEndpoint, normalStatus: number) {
  return [...Array(RATE_LIMITS[endpoint].limit).fill(normalStatus), 429, 429]
}

let totpSecret: string
let passwordHash: string

async function removeTestData() {
  await db.project.deleteMany({ where: { key: PROJECT_KEY } })
  await db.user.deleteMany({
    where: { OR: [{ id: { startsWith: 'rl-routes-' } }, { username: { startsWith: 'rl-reg-' } }] },
  })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { startsWith: 'rl-routes-' } } })
}

async function counters(endpoint: RateLimitEndpoint) {
  const rows = await db.rateLimit.findMany({ where: { endpoint }, orderBy: { identifier: 'asc' } })
  return rows.map((row) => ({ identifier: row.identifier, count: row.count }))
}

beforeAll(async () => {
  await removeTestData()
  // A cheap hash keeps the suite fast; verifyPassword honours the cost stored in the hash.
  passwordHash = await bcrypt.hash(PASSWORD, 4)
  totpSecret = generateTotpSecret()
  await db.user.createMany({
    data: [
      { id: USER_ID, username: 'rl-routes-user', name: 'User', passwordHash },
      { id: OTHER_USER_ID, username: 'rl-routes-other-user', name: 'Other', passwordHash },
      {
        id: ADMIN_ID,
        username: 'rl-routes-admin',
        name: 'Admin',
        passwordHash,
        isSystemAdmin: true,
      },
      {
        id: TOTP_USER_ID,
        username: 'rl-routes-totp-user',
        name: 'Totp',
        passwordHash,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
      },
    ],
  })
  // forgot-password and send-verification return before their limiter while
  // email is off. The console provider only logs.
  await updateSystemSettingsRow({
    emailEnabled: true,
    emailProvider: 'console',
    emailPasswordReset: true,
    emailVerification: true,
  })
})

afterAll(async () => {
  await removeTestData()
  await db.rateLimit.deleteMany()
  await updateSystemSettingsRow({
    emailEnabled: false,
    emailProvider: 'none',
    emailVerification: false,
  })
})

beforeEach(async () => {
  await db.rateLimit.deleteMany()
  // A password change that slips past its limit must not break the tests after it.
  await db.user.updateMany({ where: { id: { startsWith: 'rl-routes-' } }, data: { passwordHash } })
  await db.user.update({
    where: { id: TOTP_USER_ID },
    data: {
      totpEnabled: true,
      totpSecret: encryptTotpSecret(totpSecret),
      totpLastUsedAt: null,
      totpRecoveryCodes: Prisma.DbNull,
    },
  })
  session.user = null
})

afterEach(() => {
  vi.useRealTimers()
})

describe('documented limits', () => {
  it('registration: 5 per hour per client', async () => {
    const result = await statuses(7, (i) =>
      REGISTER(request('POST', { username: `rl-reg-seq-${i}`, name: 'Reg', password: PASSWORD })),
    )

    expect(result).toEqual(trippedAfter('auth/register', 200))
    expect(await db.user.count({ where: { username: { startsWith: 'rl-reg-seq-' } } })).toBe(5)
  })

  it('registration: rejected attempts count as well', async () => {
    const result = await statuses(7, () =>
      REGISTER(request('POST', { username: 'rl-routes-user', name: 'Taken', password: PASSWORD })),
    )

    expect(result).toEqual(trippedAfter('auth/register', 400))
  })

  it('password change: 5 per 15 minutes per user', async () => {
    signInAs(USER_ID)

    const result = await statuses(7, (i) =>
      CHANGE_PASSWORD(
        request(
          'PATCH',
          { currentPassword: WRONG_PASSWORD, newPassword: 'AnotherPass12345' },
          `client-${i}`,
        ),
      ),
    )

    expect(result).toEqual(trippedAfter('me/password', 401))
  })

  it('password change: the correct password is refused too once the limit is reached', async () => {
    signInAs(USER_ID)
    await statuses(5, () =>
      CHANGE_PASSWORD(
        request('PATCH', { currentPassword: WRONG_PASSWORD, newPassword: 'AnotherPass12345' }),
      ),
    )

    const response = await CHANGE_PASSWORD(
      request('PATCH', { currentPassword: PASSWORD, newPassword: 'AnotherPass12345' }),
    )

    expect(response.status).toBe(429)
    const user = await db.user.findUnique({ where: { id: USER_ID } })
    expect(await bcrypt.compare(PASSWORD, user?.passwordHash ?? '')).toBe(true)
  })

  it('login: 10 failures per 15 minutes per username', async () => {
    const result = await statuses(12, () =>
      LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: WRONG_PASSWORD })),
    )

    expect(result).toEqual(trippedAfter('auth/login', 401))
  })

  it('login: 10 failures per 15 minutes per client for unknown usernames', async () => {
    const result = await statuses(12, (i) =>
      LOGIN_CHECK(request('POST', { username: `rl-nobody-${i}`, password: WRONG_PASSWORD })),
    )

    expect(result).toEqual(trippedAfter('auth/login', 401))
  })
})

describe('login counts failures only', () => {
  it('never blocks a user who keeps signing in correctly', async () => {
    const result = await statuses(15, () =>
      LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: PASSWORD })),
    )

    expect(result).toEqual(Array(15).fill(200))
  })

  it('accepts the correct password after a few failures, without forgetting them', async () => {
    await statuses(3, () =>
      LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: WRONG_PASSWORD })),
    )

    const response = await LOGIN_CHECK(
      request('POST', { username: 'rl-routes-user', password: PASSWORD }),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ requires2FA: false })
    const row = await db.rateLimit.findUnique({
      where: { identifier_endpoint: { identifier: 'rl-routes-user', endpoint: 'auth/login' } },
    })
    expect(row?.count).toBe(3)
  })

  it('refuses even the correct password while the account is locked out', async () => {
    await statuses(10, () =>
      LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: WRONG_PASSWORD })),
    )

    const response = await LOGIN_CHECK(
      request('POST', { username: 'rl-routes-user', password: PASSWORD }),
    )

    expect(response.status).toBe(429)
  })

  it('locks out one username without affecting another', async () => {
    await statuses(11, () =>
      LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: WRONG_PASSWORD })),
    )

    const response = await LOGIN_CHECK(
      request('POST', { username: 'rl-routes-other-user', password: WRONG_PASSWORD }),
    )

    expect(response.status).toBe(401)
  })

  it('lets only 10 of 20 simultaneous wrong passwords be tried', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        LOGIN_CHECK(request('POST', { username: 'rl-routes-user', password: WRONG_PASSWORD })),
      ),
    )

    const result = responses.map((r) => r.status)
    expect(result.filter((s) => s === 401)).toHaveLength(10)
    expect(result.filter((s) => s === 429)).toHaveLength(10)
  })
})

describe('two-factor login verification counts failures only', () => {
  const verify = (body: Record<string, unknown>) => LOGIN_2FA_VERIFY(request('POST', body))
  const totpLogin = (code: string) =>
    verify({ username: 'rl-routes-totp-user', password: PASSWORD, code })

  it('trips after 5 wrong codes, and then refuses a valid code', async () => {
    const result = await statuses(7, () => totpLogin('000000'))
    const valid = await totpLogin(generateSync({ secret: totpSecret }))

    expect(result).toEqual(trippedAfter('auth/2fa', 401))
    expect(valid.status).toBe(429)
  })

  // A wrong password is a password guess: it counts toward the login limit
  // (10), which this route shares with the password pre-check and the sign-in
  // callback, and not toward the code limit (PUNT-460)
  it('trips after 10 wrong passwords, on the login limit', async () => {
    const result = await statuses(12, () =>
      verify({ username: 'rl-routes-totp-user', password: WRONG_PASSWORD, code: '000000' }),
    )

    expect(result).toEqual(trippedAfter('auth/login', 401))
    expect(await counters('auth/login')).toEqual([{ identifier: 'rl-routes-totp-user', count: 10 }])
    expect(await counters('auth/2fa')).toEqual([])
  })

  it('trips per client for unknown usernames, on the login limit', async () => {
    const result = await statuses(12, (i) =>
      verify({ username: `rl-nobody-${i}`, password: WRONG_PASSWORD, code: '000000' }),
    )

    expect(result).toEqual(trippedAfter('auth/login', 401))
    expect(await counters('auth/2fa')).toEqual([])
  })

  it('does not count valid codes', async () => {
    const result = await statuses(8, () => totpLogin(generateSync({ secret: totpSecret })))

    expect(result).toEqual(Array(8).fill(200))
  })

  it('does not count a valid code that was already used', async () => {
    // Mark as used every window whose code the verifier can accept while this
    // test runs: up to the one after next, in case the clock crosses a boundary.
    const currentWindowStart = Math.floor(Date.now() / 30_000) * 30_000
    await db.user.update({
      where: { id: TOTP_USER_ID },
      data: { totpLastUsedAt: new Date(currentWindowStart + 60_000) },
    })

    const result = await statuses(8, () => totpLogin(generateSync({ secret: totpSecret })))

    expect(result).toEqual(Array(8).fill(401))
  })

  it('does not count a correct password for an account without two-factor', async () => {
    const result = await statuses(8, () =>
      verify({ username: 'rl-routes-user', password: PASSWORD, code: '000000' }),
    )

    expect(result).toEqual(Array(8).fill(400))
  })

  it('trips after 5 wrong recovery codes, and then refuses a valid one', async () => {
    await db.user.update({
      where: { id: TOTP_USER_ID },
      data: { totpRecoveryCodes: [await bcrypt.hash('ABCDE-12345', 4)] },
    })
    const recoveryLogin = (code: string) =>
      verify({ username: 'rl-routes-totp-user', password: PASSWORD, code, isRecoveryCode: true })

    const result = await statuses(7, () => recoveryLogin('WRONG-00000'))
    const valid = await recoveryLogin('ABCDE-12345')

    expect(result).toEqual(trippedAfter('auth/2fa', 401))
    expect(valid.status).toBe(429)
  })

  it('does not count a valid recovery code', async () => {
    await db.user.update({
      where: { id: TOTP_USER_ID },
      data: { totpRecoveryCodes: [await bcrypt.hash('ABCDE-12345', 4)] },
    })
    await statuses(2, () => totpLogin('000000'))

    const response = await verify({
      username: 'rl-routes-totp-user',
      password: PASSWORD,
      code: 'abcde-12345',
      isRecoveryCode: true,
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ verified: true })
    expect(await counters('auth/2fa')).toEqual([{ identifier: 'rl-routes-totp-user', count: 2 }])
  })

  it('does not count a recovery code attempt when the account has no recovery codes', async () => {
    const result = await statuses(8, () =>
      verify({
        username: 'rl-routes-totp-user',
        password: PASSWORD,
        code: 'ABCDE-12345',
        isRecoveryCode: true,
      }),
    )

    expect(result).toEqual(Array(8).fill(400))
  })

  it('lets only 5 of 20 simultaneous wrong codes be tried', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => totpLogin('000000')))

    const result = responses.map((r) => r.status)
    expect(result.filter((s) => s === 401)).toHaveLength(5)
    expect(result.filter((s) => s === 429)).toHaveLength(15)
  })
})

describe('every other limited route', () => {
  it('forgot password: 3 per hour for one email address, whichever client asks', async () => {
    const result = await statuses(5, (i) =>
      FORGOT_PASSWORD(request('POST', { email: 'rl-nobody@example.invalid' }, `client-${i}`)),
    )

    expect(result).toEqual(trippedAfter('auth/forgot-password', 200))
  })

  it('forgot password: 3 per hour for one client, whichever address it asks about', async () => {
    const result = await statuses(5, (i) =>
      FORGOT_PASSWORD(request('POST', { email: `rl-nobody-${i}@example.invalid` })),
    )

    expect(result).toEqual(trippedAfter('auth/forgot-password', 200))
  })

  it("forgot password: a client over its own limit cannot use up an address's limit", async () => {
    await statuses(3, (i) =>
      FORGOT_PASSWORD(request('POST', { email: `rl-nobody-${i}@example.invalid` })),
    )

    const result = await statuses(4, () =>
      FORGOT_PASSWORD(request('POST', { email: 'rl-victim@example.invalid' })),
    )

    expect(result).toEqual([429, 429, 429, 429])
    expect(await db.rateLimit.count({ where: { identifier: 'rl-victim@example.invalid' } })).toBe(0)
  })

  it('reset password: 5 per 15 minutes', async () => {
    const result = await statuses(7, () =>
      RESET_PASSWORD(request('POST', { token: 'not-a-real-token', password: PASSWORD })),
    )

    expect(result).toEqual(trippedAfter('auth/reset-password', 400))
  })

  it('verify email: 10 per 15 minutes', async () => {
    const result = await statuses(12, () =>
      VERIFY_EMAIL(request('POST', { token: 'not-a-real-token' })),
    )

    expect(result).toEqual(trippedAfter('auth/verify-email', 400))
  })

  it('send verification email: 3 per hour per user', async () => {
    signInAs(USER_ID) // has no email address, so nothing is ever sent

    const result = await statuses(5, () => SEND_VERIFICATION(request('POST', {})))

    expect(result).toEqual(trippedAfter('auth/send-verification', 400))
  })

  it('email change: 5 per 15 minutes per user', async () => {
    signInAs(USER_ID)

    const result = await statuses(7, (i) =>
      CHANGE_EMAIL(
        request(
          'PATCH',
          { email: 'rl-new@example.invalid', password: WRONG_PASSWORD },
          `client-${i}`,
        ),
      ),
    )

    expect(result).toEqual(trippedAfter('me/email', 401))
  })

  it('account deletion: 3 per hour per user, whatever the client', async () => {
    signInAs(USER_ID)

    const result = await statuses(5, (i) =>
      DELETE_ACCOUNT(
        request(
          'DELETE',
          { password: WRONG_PASSWORD, confirmation: 'DELETE MY ACCOUNT' },
          `client-${i}`,
        ),
      ),
    )

    expect(result).toEqual(trippedAfter('me/account/delete', 401))
    expect(await db.user.count({ where: { id: USER_ID } })).toBe(1)
    expect(await counters('me/account/delete')).toEqual([{ identifier: USER_ID, count: 3 }])
  })

  it('account deletion: the refusal carries the rate limit headers', async () => {
    signInAs(USER_ID)
    await db.rateLimit.create({
      data: { identifier: USER_ID, endpoint: 'me/account/delete', count: 3 },
    })

    const response = await DELETE_ACCOUNT(
      request('DELETE', { password: PASSWORD, confirmation: 'DELETE MY ACCOUNT' }),
    )

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(await response.json()).toMatchObject({
      error: expect.stringMatching(/^Too many requests\. Please try again in /),
      retryAfter: expect.any(String),
    })
    expect(await db.user.count({ where: { id: USER_ID } })).toBe(1)
  })

  it('two-factor management: 5 per 15 minutes per user, shared by its three routes', async () => {
    signInAs(USER_ID)

    const result = [
      ...(await statuses(3, () => ME_2FA_VERIFY(request('POST', { code: '000000' })))),
      (await ME_2FA_DISABLE(request('POST', { password: WRONG_PASSWORD, totpCode: '000000' })))
        .status,
      (await ME_2FA_REGENERATE(request('POST', { password: WRONG_PASSWORD, totpCode: '000000' })))
        .status,
      (await ME_2FA_VERIFY(request('POST', { code: '000000' }))).status,
      (await ME_2FA_DISABLE(request('POST', { password: WRONG_PASSWORD, totpCode: '000000' })))
        .status,
      (await ME_2FA_REGENERATE(request('POST', { password: WRONG_PASSWORD, totpCode: '000000' })))
        .status,
    ]

    expect(result).toEqual([400, 400, 400, 400, 400, 429, 429, 429])
  })

  it('two-factor management: one user reaching the limit does not block another', async () => {
    signInAs(USER_ID)
    await statuses(6, () => ME_2FA_VERIFY(request('POST', { code: '000000' })))

    signInAs(OTHER_USER_ID)
    const response = await ME_2FA_VERIFY(request('POST', { code: '000000' }))

    expect(response.status).toBe(400)
  })

  it('admin user creation: 20 per minute per admin', async () => {
    signInAs(ADMIN_ID, true)

    // Refused for a password that is too weak, after the admin's own password
    // was confirmed. (Wrong confirmations have a tighter limit of their own:
    // see reauth-rate-limit.db.test.ts.)
    const result = await statuses(22, (i) =>
      ADMIN_CREATE_USER(
        request(
          'POST',
          {
            username: `rl-reg-admin-${i}`,
            name: 'Never Created',
            password: 'weak',
            confirmPassword: PASSWORD,
          },
          `client-${i}`,
        ),
      ),
    )

    expect(result).toEqual(trippedAfter('admin/users', 400))
    expect(await db.user.count({ where: { username: { startsWith: 'rl-reg-admin-' } } })).toBe(0)
  })

  it('admin test email: 5 per 15 minutes per admin', async () => {
    signInAs(ADMIN_ID, true)

    const result = await statuses(7, (i) =>
      ADMIN_EMAIL_TEST(request('POST', { email: 'not-an-email' }, `client-${i}`)),
    )

    expect(result).toEqual(trippedAfter('admin/email-test', 400))
  })

  it('project creation: 10 per hour per user, whatever the client', async () => {
    signInAs(USER_ID)

    const result = await statuses(12, (i) =>
      CREATE_PROJECT(request('POST', { name: '' }, `client-${i}`)),
    )

    expect(result).toEqual(trippedAfter('projects/create', 400))
    expect(await counters('projects/create')).toEqual([{ identifier: USER_ID, count: 10 }])
  })
})

describe('a request under the limit still does its job, and is counted once', () => {
  it('registration creates the account and its verification token', async () => {
    const response = await REGISTER(
      request('POST', {
        username: 'rl-reg-with-email',
        name: 'Reg',
        email: 'rl-reg-with-email@example.invalid',
        password: PASSWORD,
      }),
    )

    expect(response.status).toBe(200)
    const user = await db.user.findFirst({ where: { username: 'rl-reg-with-email' } })
    expect(user?.email).toBe('rl-reg-with-email@example.invalid')
    expect(await db.emailVerificationToken.count({ where: { userId: user?.id } })).toBe(1)
    expect(await counters('auth/register')).toEqual([
      { identifier: expect.stringMatching(/^fingerprint:/), count: 1 },
    ])
  })

  it('password change stores the new password', async () => {
    signInAs(USER_ID)

    const response = await CHANGE_PASSWORD(
      request('PATCH', { currentPassword: PASSWORD, newPassword: 'AnotherPass12345' }),
    )

    expect(response.status).toBe(200)
    const user = await db.user.findUnique({ where: { id: USER_ID } })
    expect(await bcrypt.compare('AnotherPass12345', user?.passwordHash ?? '')).toBe(true)
    expect(await counters('me/password')).toEqual([{ identifier: USER_ID, count: 1 }])
  })

  it('email change stores the new address', async () => {
    signInAs(USER_ID)

    const response = await CHANGE_EMAIL(
      request('PATCH', { email: 'rl-routes-user@example.invalid', password: PASSWORD }),
    )

    expect(response.status).toBe(200)
    expect((await db.user.findUnique({ where: { id: USER_ID } }))?.email).toBe(
      'rl-routes-user@example.invalid',
    )
    expect(await counters('me/email')).toEqual([{ identifier: USER_ID, count: 1 }])
  })

  it('send verification email creates a token for the address', async () => {
    await db.user.update({
      where: { id: OTHER_USER_ID },
      data: { email: 'rl-routes-other-user@example.invalid', emailVerified: null },
    })
    signInAs(OTHER_USER_ID)

    const response = await SEND_VERIFICATION(request('POST', {}))

    expect(response.status).toBe(200)
    expect(await db.emailVerificationToken.count({ where: { userId: OTHER_USER_ID } })).toBe(1)
    expect(await counters('auth/send-verification')).toEqual([
      { identifier: OTHER_USER_ID, count: 1 },
    ])
  })

  it('account deletion removes the account', async () => {
    await db.user.create({
      data: { id: 'rl-routes-doomed', username: 'rl-routes-doomed', name: 'Doomed', passwordHash },
    })
    signInAs('rl-routes-doomed')

    const response = await DELETE_ACCOUNT(
      request('DELETE', { password: PASSWORD, confirmation: 'DELETE MY ACCOUNT' }),
    )

    expect(response.status).toBe(200)
    expect(await db.user.count({ where: { id: 'rl-routes-doomed' } })).toBe(0)
    // The counter was kept under the user's id and went with the account
    expect(await counters('me/account/delete')).toEqual([])
  })

  it('two-factor setup, recovery code regeneration and disabling all work in turn', async () => {
    await db.user.update({ where: { id: TOTP_USER_ID }, data: { totpEnabled: false } })
    signInAs(TOTP_USER_ID)
    const code = () => generateSync({ secret: totpSecret })
    // One authenticator code authorises one action, so each of these needs the
    // code of a later 30-second window than the one before it.
    vi.useFakeTimers({ toFake: ['Date'] })
    const waitForNextCode = () => vi.setSystemTime(Date.now() + 30_000)

    // Switching it on needs the password as well as the first code (PUNT-465)
    const enabled = await ME_2FA_VERIFY(request('POST', { code: code(), password: PASSWORD }))
    const regenerated = await ME_2FA_REGENERATE(
      request('POST', { password: PASSWORD, totpCode: code() }),
    )
    waitForNextCode()
    const disabled = await ME_2FA_DISABLE(request('POST', { password: PASSWORD, totpCode: code() }))

    expect(enabled.status).toBe(200)
    expect((await enabled.json()).recoveryCodes).toHaveLength(8)
    expect(regenerated.status).toBe(200)
    expect((await regenerated.json()).recoveryCodes).toHaveLength(8)
    expect(disabled.status).toBe(200)
    expect(await disabled.json()).toEqual({ disabled: true })
    const user = await db.user.findUnique({ where: { id: TOTP_USER_ID } })
    expect(user?.totpEnabled).toBe(false)
    expect(user?.totpSecret).toBeNull()
    expect(await counters('me/2fa')).toEqual([{ identifier: TOTP_USER_ID, count: 3 }])
  })

  it('admin user creation creates the user', async () => {
    signInAs(ADMIN_ID, true)

    const response = await ADMIN_CREATE_USER(
      request('POST', {
        username: 'rl-reg-by-admin',
        name: 'Created',
        password: PASSWORD,
        isSystemAdmin: true,
        confirmPassword: PASSWORD,
      }),
    )

    expect(response.status).toBe(201)
    const created = await db.user.findFirst({ where: { username: 'rl-reg-by-admin' } })
    expect(created?.isSystemAdmin).toBe(true)
    expect(await counters('admin/users')).toEqual([{ identifier: ADMIN_ID, count: 1 }])
  })

  it('admin test email is handed to the email provider', async () => {
    signInAs(ADMIN_ID, true)

    const response = await ADMIN_EMAIL_TEST(
      request('POST', { email: 'rl-routes-admin@example.invalid' }),
    )

    expect(response.status).toBe(200)
    expect(await counters('admin/email-test')).toEqual([{ identifier: ADMIN_ID, count: 1 }])
  })

  it('project creation creates the project with its creator as a member', async () => {
    signInAs(USER_ID)

    const response = await CREATE_PROJECT(
      request('POST', { name: 'Rate limit routes', key: PROJECT_KEY, color: '#336699' }),
    )

    expect(response.ok).toBe(true)
    const project = await db.project.findUnique({
      where: { key: PROJECT_KEY },
      include: { columns: true, members: true },
    })
    expect(project?.columns).toHaveLength(4)
    expect(project?.members.map((member) => member.userId)).toContain(USER_ID)
    expect(await counters('projects/create')).toEqual([{ identifier: USER_ID, count: 1 }])
  })
})

describe('simultaneous requests', () => {
  it('creates only 5 accounts when 20 registrations arrive at once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        REGISTER(request('POST', { username: `rl-reg-par-${i}`, name: 'Reg', password: PASSWORD })),
      ),
    )

    const result = responses.map((r) => r.status)
    expect(result.filter((s) => s === 200)).toHaveLength(5)
    expect(result.filter((s) => s === 429)).toHaveLength(15)
    expect(await db.user.count({ where: { username: { startsWith: 'rl-reg-par-' } } })).toBe(5)
  })
})

describe('who shares a limit', () => {
  // Where the user is known, the limit belongs to the user. The fingerprint of
  // the request headers is no identity: changing the User-Agent would start a
  // fresh counter, and two users whose browsers send the same headers would
  // share one.
  const USER_KEYED = [
    {
      name: 'password change',
      endpoint: 'me/password',
      admin: false,
      normalStatus: 401,
      send: (client: string) =>
        CHANGE_PASSWORD(
          request(
            'PATCH',
            { currentPassword: WRONG_PASSWORD, newPassword: 'AnotherPass12345' },
            client,
          ),
        ),
    },
    {
      name: 'email change',
      endpoint: 'me/email',
      admin: false,
      normalStatus: 401,
      send: (client: string) =>
        CHANGE_EMAIL(
          request('PATCH', { email: 'rl-new@example.invalid', password: WRONG_PASSWORD }, client),
        ),
    },
    {
      name: 'admin user creation',
      endpoint: 'admin/users',
      admin: true,
      normalStatus: 400,
      send: (client: string) => ADMIN_CREATE_USER(request('POST', { username: 'x' }, client)),
    },
    {
      name: 'admin test email',
      endpoint: 'admin/email-test',
      admin: true,
      normalStatus: 400,
      send: (client: string) =>
        ADMIN_EMAIL_TEST(request('POST', { email: 'not-an-email' }, client)),
    },
  ] as const

  describe.each(USER_KEYED)('$name', ({ endpoint, admin, normalStatus, send }) => {
    const first = admin ? ADMIN_ID : USER_ID
    const second = admin ? 'rl-routes-second-admin' : OTHER_USER_ID

    beforeEach(async () => {
      if (!admin) return
      await db.user.upsert({
        where: { id: second },
        update: {},
        create: {
          id: second,
          username: second,
          name: 'Second Admin',
          passwordHash,
          isSystemAdmin: true,
        },
      })
    })

    it('gives a user no fresh limit for changing the request headers', async () => {
      signInAs(first, admin)
      const limit = RATE_LIMITS[endpoint].limit
      await statuses(limit, () => send('first-browser'))

      expect((await send('first-browser')).status).toBe(429)
      expect((await send('second-browser')).status).toBe(429)
      expect(await counters(endpoint)).toEqual([{ identifier: first, count: limit }])
    })

    it('does not block another user whose requests carry the same headers', async () => {
      signInAs(first, admin)
      await statuses(RATE_LIMITS[endpoint].limit + 1, () => send('shared-browser'))

      signInAs(second, admin)

      expect((await send('shared-browser')).status).toBe(normalStatus)
    })
  })

  it('never blocks a user who stays under the limit', async () => {
    signInAs(USER_ID)

    const result = await statuses(5, () =>
      CHANGE_PASSWORD(
        request('PATCH', { currentPassword: WRONG_PASSWORD, newPassword: 'AnotherPass12345' }),
      ),
    )

    expect(result).toEqual(Array(5).fill(401))
  })
})

describe('429 responses keep their shape', () => {
  it('shared helper: message, retryAfter, X-RateLimit-* and Retry-After', async () => {
    const send = () => RESET_PASSWORD(request('POST', { token: 'x', password: PASSWORD }))
    await statuses(5, send)

    const response = await send()
    const body = await response.json()

    expect(response.status).toBe(429)
    expect(body.error).toMatch(/^Too many requests\. Please try again in \d+ minutes?\.$/)
    expect(Number.isNaN(Date.parse(body.retryAfter))).toBe(false)
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(response.headers.get('X-RateLimit-Reset')).toBe(body.retryAfter)
    const retryAfter = Number(response.headers.get('Retry-After'))
    expect(retryAfter).toBeGreaterThan(14 * 60)
    expect(retryAfter).toBeLessThanOrEqual(15 * 60)
  })

  it('registration: its own message, with the same fields and headers', async () => {
    const send = () =>
      REGISTER(request('POST', { username: 'rl-routes-user', name: 'Taken', password: PASSWORD }))
    await statuses(5, send)

    const response = await send()
    const body = await response.json()

    expect(response.status).toBe(429)
    expect(body).toEqual({
      error: 'Too many registration attempts. Please try again later.',
      retryAfter: expect.any(String),
    })
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(response.headers.get('X-RateLimit-Reset')).toBe(body.retryAfter)
    const reset = Date.parse(body.retryAfter)
    expect(reset - Date.now()).toBeGreaterThan(59 * 60 * 1000)
    expect(reset - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000)
    const retryAfter = Number(response.headers.get('Retry-After'))
    expect(retryAfter).toBeGreaterThan(59 * 60)
    expect(retryAfter).toBeLessThanOrEqual(60 * 60)
  })

  it.each([
    [
      'password change',
      () =>
        CHANGE_PASSWORD(
          request('PATCH', { currentPassword: WRONG_PASSWORD, newPassword: 'AnotherPass12345' }),
        ),
    ],
    [
      'email change',
      () =>
        CHANGE_EMAIL(
          request('PATCH', { email: 'rl-new@example.invalid', password: WRONG_PASSWORD }),
        ),
    ],
  ])('%s: the shared message, fields and headers', async (_name, send) => {
    signInAs(USER_ID)
    await statuses(5, send)

    const response = await send()
    const body = await response.json()

    expect(response.status).toBe(429)
    expect(body.error).toMatch(/^Too many requests\. Please try again in \d+ minutes?\.$/)
    expect(Number.isNaN(Date.parse(body.retryAfter))).toBe(false)
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0')
    expect(response.headers.get('X-RateLimit-Reset')).toBe(body.retryAfter)
    const retryAfter = Number(response.headers.get('Retry-After'))
    expect(retryAfter).toBeGreaterThan(14 * 60)
    expect(retryAfter).toBeLessThanOrEqual(15 * 60)
  })
})
