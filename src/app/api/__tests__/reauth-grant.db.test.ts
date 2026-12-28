/**
 * Integration tests for the re-auth grant (real test database and real
 * handlers; only the session is mocked).
 *
 * One confirmation of the password at POST /api/me/reauth yields a grant that
 * PATCH /api/admin/users/[username] accepts in place of credentials for a few
 * minutes, so that a bulk change or an undo does not need a password per
 * request. The grant must be worth nothing outside the user, the session, the
 * purpose and the time it was issued for.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ADMIN_ID = 'punt456-grant-admin'
const OTHER_ADMIN_ID = 'punt456-grant-admin-2'
const TOTP_ADMIN_ID = 'punt456-grant-admin-totp'
const MEMBER_ID = 'punt456-grant-member'
const TARGETS = ['punt456-grant-t1', 'punt456-grant-t2', 'punt456-grant-t3']
const PASSWORD = 'Correct-Horse-456'
const RECOVERY_CODES = ['AAAAA-00001', 'BBBBB-00002']
const TTL_MS = 5 * 60 * 1000
const BCRYPT_TEST_ROUNDS = 4

const session = vi.hoisted(() => ({
  user: { id: '', username: '', isSystemAdmin: true, isActive: true },
  /** What auth() says about the request's session cookie; null for none. */
  binding: null as { userId: string; sessionId: string } | null,
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => session.user),
  requireSystemAdmin: vi.fn(async () => {
    if (!session.user.isSystemAdmin) throw new Error('Forbidden: System admin required')
    return session.user
  }),
  getSessionBinding: vi.fn(async () => session.binding),
}))

import { DELETE as RESET_USER_2FA } from '@/app/api/admin/users/[username]/2fa/route'
import { DELETE as DELETE_USER, PATCH as UPDATE_USER } from '@/app/api/admin/users/[username]/route'
import { POST as CREATE_USER } from '@/app/api/admin/users/route'
import { POST as CONFIRM } from '@/app/api/me/reauth/route'
import { db } from '@/lib/db'
import {
  decodeReauthGrant,
  encodeReauthGrant,
  type ReauthGrantClaims,
  reauthGrantCookieName,
} from '@/lib/reauth'
import { encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

// Each test makes a few dozen round trips to a database that other test runs may share.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const COOKIE_NAME = reauthGrantCookieName('admin-users')

/** Be this user in this browser session. */
function signInAs(userId: string, sessionId: string | null, isSystemAdmin = true) {
  session.user = { id: userId, username: userId, isSystemAdmin, isActive: true }
  session.binding = sessionId === null ? null : { userId, sessionId }
}

function request(
  method: string,
  body: unknown,
  { cookie, url = 'http://localhost:3000/api' }: { cookie?: string; url?: string } = {},
) {
  return new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  })
}

/** Confirm the password; returns the response and the grant cookie it set, if any. */
async function confirm(body: Record<string, unknown> = {}, url?: string) {
  const response = await CONFIRM(
    request('POST', { purpose: 'admin-users', password: PASSWORD, ...body }, { url }),
  )
  const setCookie = response.headers.get('set-cookie')
  const value = setCookie?.match(new RegExp(`${COOKIE_NAME.replace(/\./g, '\\.')}=([^;]*)`))?.[1]
  return {
    status: response.status,
    body: await response.json(),
    setCookie,
    token: value ?? null,
    cookie: value ? `${COOKIE_NAME}=${value}` : undefined,
  }
}

/** A grant for the admin in session A, as a Cookie header. */
async function grantForAdmin() {
  signInAs(ADMIN_ID, 'session-A')
  const { cookie } = await confirm()
  if (!cookie) throw new Error('no grant was issued')
  return cookie
}

async function patchUser(username: string, body: Record<string, unknown>, cookie?: string) {
  const response = await UPDATE_USER(request('PATCH', body, { cookie }), {
    params: Promise.resolve({ username }),
  })
  return { status: response.status, body: await response.json() }
}

const REAUTH_REQUIRED = {
  error: 'Password is required to confirm this action',
  reauthRequired: true,
}

const user = (id: string) => db.user.findUniqueOrThrow({ where: { id } })

function cookieOf(claims: ReauthGrantClaims) {
  return `${COOKIE_NAME}=${encodeReauthGrant(claims)}`
}

let totpSecret: string

async function cleanup() {
  await db.rateLimit.deleteMany()
  await db.user.deleteMany({ where: { id: { startsWith: 'punt456-grant-' } } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  vi.stubEnv('AUTH_URL', 'http://localhost:3000')
  await cleanup()

  // Freeze the clock ten seconds into a 30-second TOTP step. Only Date is
  // faked; timers still run.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Math.floor(Date.now() / 30_000) * 30_000 + 10_000)

  const passwordHash = await bcrypt.hash(PASSWORD, BCRYPT_TEST_ROUNDS)
  totpSecret = generateTotpSecret()
  await db.user.createMany({
    data: [
      { id: ADMIN_ID, username: ADMIN_ID, name: 'Admin', passwordHash, isSystemAdmin: true },
      {
        id: OTHER_ADMIN_ID,
        username: OTHER_ADMIN_ID,
        name: 'Other Admin',
        passwordHash,
        isSystemAdmin: true,
      },
      {
        id: TOTP_ADMIN_ID,
        username: TOTP_ADMIN_ID,
        name: 'Totp Admin',
        passwordHash,
        isSystemAdmin: true,
        totpEnabled: true,
        totpSecret: encryptTotpSecret(totpSecret),
        totpRecoveryCodes: await Promise.all(
          RECOVERY_CODES.map((code) => bcrypt.hash(code, BCRYPT_TEST_ROUNDS)),
        ),
      },
      { id: MEMBER_ID, username: MEMBER_ID, name: 'Member', passwordHash },
      ...TARGETS.map((id) => ({ id, username: id, name: id, passwordHash })),
    ],
  })
  signInAs(ADMIN_ID, 'session-A')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/me/reauth', () => {
  it('answers a right password with a grant in an HTTP-only, same-site cookie', async () => {
    const result = await confirm()

    expect(result.status).toBe(200)
    expect(result.body).toEqual({
      success: true,
      purpose: 'admin-users',
      expiresAt: new Date(Date.now() + TTL_MS).toISOString(),
    })
    const attributes = (result.setCookie ?? '').toLowerCase()
    expect(attributes).toContain('httponly')
    expect(attributes).toContain('samesite=strict')
    expect(attributes).toContain('path=/')
    expect(attributes).toContain(`max-age=${TTL_MS / 1000}`)
    expect(attributes).not.toContain('secure')
    expect(decodeReauthGrant(result.token ?? '')).toEqual({
      uid: ADMIN_ID,
      sid: 'session-A',
      purpose: 'admin-users',
      pca: 0,
      iat: Date.now(),
      exp: Date.now() + TTL_MS,
    })
  })

  it('marks the cookie Secure when the site is served over HTTPS', async () => {
    const result = await confirm({}, 'https://punt.example.test/api/me/reauth')

    expect((result.setCookie ?? '').toLowerCase()).toContain('secure')
  })

  it('issues nothing for a wrong password, and counts it', async () => {
    const result = await confirm({ password: 'not-the-password' })

    expect(result.status).toBe(401)
    expect(result.body).toEqual({ error: 'Invalid password' })
    expect(result.setCookie).toBeNull()
    const counted = await db.rateLimit.findUnique({
      where: { identifier_endpoint: { identifier: ADMIN_ID, endpoint: 'auth/reauth' } },
    })
    expect(counted?.count).toBe(1)
  })

  it('stops checking passwords after five wrong ones', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 7; i++) {
      statuses.push((await confirm({ password: 'not-the-password' })).status)
    }
    const right = await confirm()

    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429])
    expect(right.status).toBe(429)
    expect(right.setCookie).toBeNull()
  })

  it.each([
    ['no password', { password: undefined }],
    ['an empty password', { password: '' }],
    ['no purpose', { purpose: undefined }],
    ['a purpose that does not exist', { purpose: 'everything' }],
  ])('refuses a request with %s', async (_name, body) => {
    const result = await confirm(body)

    expect(result.status).toBe(400)
    expect(result.setCookie).toBeNull()
  })

  it('gives no admin grant to a user who is not a system admin', async () => {
    signInAs(MEMBER_ID, 'session-M', false)

    const result = await confirm()

    expect(result.status).toBe(403)
    expect(result.setCookie).toBeNull()
  })

  it('gives no grant to a request without a browser session, such as one with an API key', async () => {
    signInAs(ADMIN_ID, null)

    const result = await confirm()

    expect(result.status).toBe(400)
    expect(result.setCookie).toBeNull()
  })

  it("gives no grant when the session cookie is another user's", async () => {
    // An API key of one user sent along with the session cookie of another
    signInAs(ADMIN_ID, 'session-A')
    session.binding = { userId: OTHER_ADMIN_ID, sessionId: 'session-B' }

    const result = await confirm()

    expect(result.status).toBe(400)
    expect(result.setCookie).toBeNull()
  })

  describe('for an admin with two-factor authentication', () => {
    beforeEach(() => {
      signInAs(TOTP_ADMIN_ID, 'session-T')
    })

    it('asks for a code', async () => {
      const result = await confirm()

      expect(result.status).toBe(401)
      expect(result.body).toEqual({ error: '2FA code required', requires2fa: true })
      expect(result.setCookie).toBeNull()
    })

    it('refuses a wrong code', async () => {
      const wrong = generateSync({ secret: totpSecret }) === '000000' ? '000001' : '000000'

      const result = await confirm({ totpCode: wrong })

      expect(result.status).toBe(401)
      expect(result.setCookie).toBeNull()
    })

    it('accepts an authenticator code, once', async () => {
      const totpCode = generateSync({ secret: totpSecret })

      const results = await Promise.all([
        confirm({ totpCode }),
        confirm({ totpCode }),
        confirm({ totpCode }),
      ])

      expect(results.map((result) => result.status).sort()).toEqual([200, 401, 401])
      expect(results.filter((result) => result.cookie)).toHaveLength(1)
    })

    it('accepts a recovery code however it was typed, and uses it up', async () => {
      const first = await confirm({ totpCode: ' aaaaa-00001 ', isRecoveryCode: true })
      const again = await confirm({ totpCode: 'AAAAA-00001', isRecoveryCode: true })

      expect(first.status).toBe(200)
      expect(first.cookie).toBeDefined()
      expect(again.status).toBe(401)
    })

    it('one confirmation with a code then covers a whole batch', async () => {
      const { cookie } = await confirm({ totpCode: generateSync({ secret: totpSecret }) })

      const results = await Promise.all(
        TARGETS.map((username) => patchUser(username, { isActive: false }, cookie)),
      )

      expect(results.map((result) => result.status)).toEqual([200, 200, 200])
    })
  })
})

describe('PATCH /api/admin/users/[username] with a grant', () => {
  it('needs no credentials while the grant is valid', async () => {
    const cookie = await grantForAdmin()

    const disabled = await patchUser(TARGETS[0], { isActive: false }, cookie)
    const promoted = await patchUser(TARGETS[1], { isSystemAdmin: true }, cookie)

    expect(disabled.status).toBe(200)
    expect(promoted.status).toBe(200)
    expect((await user(TARGETS[0])).isActive).toBe(false)
    expect((await user(TARGETS[1])).isSystemAdmin).toBe(true)
  })

  it('covers a bulk change and its undo and redo: many requests, one confirmation', async () => {
    const cookie = await grantForAdmin()
    const all = (body: Record<string, unknown>) =>
      Promise.all(TARGETS.map((username) => patchUser(username, body, cookie)))
    const active = async () =>
      (await db.user.findMany({ where: { id: { in: TARGETS } }, orderBy: { id: 'asc' } })).map(
        (row) => row.isActive,
      )

    const bulk = await all({ isActive: false })
    expect(bulk.map((result) => result.status)).toEqual([200, 200, 200])
    expect(await active()).toEqual([false, false, false])

    const undo = await all({ isActive: true })
    expect(undo.map((result) => result.status)).toEqual([200, 200, 200])
    expect(await active()).toEqual([true, true, true])

    const redo = await all({ isActive: false })
    expect(redo.map((result) => result.status)).toEqual([200, 200, 200])
    expect(await active()).toEqual([false, false, false])

    // None of this was a password check, so none of it touched the guess budget
    expect(await db.rateLimit.count({ where: { endpoint: 'auth/reauth', count: { gt: 0 } } })).toBe(
      0,
    )
  })

  it('is refused without a grant', async () => {
    const response = await patchUser(TARGETS[0], { isActive: false })

    expect(response.status).toBe(400)
    expect(response.body).toEqual(REAUTH_REQUIRED)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('lasts five minutes from the confirmation and is not extended by use', async () => {
    const cookie = await grantForAdmin()

    vi.setSystemTime(Date.now() + TTL_MS - 1000)
    const justInTime = await patchUser(TARGETS[0], { isActive: false }, cookie)
    vi.setSystemTime(Date.now() + 1000)
    const expired = await patchUser(TARGETS[1], { isActive: false }, cookie)

    expect(justInTime.status).toBe(200)
    expect(expired.status).toBe(400)
    expect(expired.body).toEqual(REAUTH_REQUIRED)
    expect((await user(TARGETS[1])).isActive).toBe(true)
  })

  it('is refused in another session of the same user', async () => {
    const cookie = await grantForAdmin()

    signInAs(ADMIN_ID, 'session-B')
    const response = await patchUser(TARGETS[0], { isActive: false }, cookie)

    expect(response.status).toBe(400)
    expect(response.body).toEqual(REAUTH_REQUIRED)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('is refused for another user, even another admin', async () => {
    const cookie = await grantForAdmin()

    signInAs(OTHER_ADMIN_ID, 'session-A')
    const response = await patchUser(TARGETS[0], { isSystemAdmin: true }, cookie)

    expect(response.status).toBe(400)
    expect((await user(TARGETS[0])).isSystemAdmin).toBe(false)
  })

  it('is refused for a request without a browser session, such as one with an API key', async () => {
    const cookie = await grantForAdmin()

    signInAs(ADMIN_ID, null)
    const response = await patchUser(TARGETS[0], { isActive: false }, cookie)

    expect(response.status).toBe(400)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('is refused once the password has been changed or reset', async () => {
    const cookie = await grantForAdmin()

    await db.user.update({ where: { id: ADMIN_ID }, data: { passwordChangedAt: new Date() } })
    const response = await patchUser(TARGETS[0], { isActive: false }, cookie)

    expect(response.status).toBe(400)
    expect(response.body).toEqual(REAUTH_REQUIRED)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('is refused when any part of it has been altered', async () => {
    const { token } = await confirm()
    const [version, payload, signature] = (token ?? '').split('.')
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    const reencode = (changed: Record<string, unknown>) =>
      Buffer.from(JSON.stringify({ ...claims, ...changed })).toString('base64url')
    const altered = {
      'a later expiry': `${version}.${reencode({ exp: claims.exp + 3_600_000 })}.${signature}`,
      'another user': `${version}.${reencode({ uid: OTHER_ADMIN_ID })}.${signature}`,
      'another session': `${version}.${reencode({ sid: 'session-B' })}.${signature}`,
      'a damaged signature': `${version}.${payload}.${signature.slice(0, -2)}AA`,
      'no signature': `${version}.${payload}.`,
      'another version': `v2.${payload}.${signature}`,
      'something else entirely': 'not-a-grant',
    }

    for (const [name, value] of Object.entries(altered)) {
      // For "another user" and "another session", be exactly who the altered grant names
      if (name === 'another user') signInAs(OTHER_ADMIN_ID, 'session-A')
      else if (name === 'another session') signInAs(ADMIN_ID, 'session-B')
      else signInAs(ADMIN_ID, 'session-A')

      const response = await patchUser(TARGETS[0], { isActive: false }, `${COOKIE_NAME}=${value}`)

      expect(response.status, name).toBe(400)
    }
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it("is refused when the session in the request is someone else's", async () => {
    // An API key of the admin together with another user's session cookie:
    // the grant names the admin and that other session
    signInAs(ADMIN_ID, 'session-A')
    session.binding = { userId: OTHER_ADMIN_ID, sessionId: 'session-B' }
    const now = Date.now()
    const cookie = cookieOf({
      uid: ADMIN_ID,
      sid: 'session-B',
      purpose: 'admin-users',
      pca: 0,
      iat: now,
      exp: now + TTL_MS,
    })

    const response = await patchUser(TARGETS[0], { isActive: false }, cookie)

    expect(response.status).toBe(400)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('is refused when it was signed with another secret', async () => {
    const claims: ReauthGrantClaims = {
      uid: ADMIN_ID,
      sid: 'session-A',
      purpose: 'admin-users',
      pca: 0,
      iat: Date.now(),
      exp: Date.now() + TTL_MS,
    }
    vi.stubEnv('AUTH_SECRET', 'some-other-secret')
    const forged = cookieOf(claims)
    vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
    const genuine = cookieOf(claims)

    const refused = await patchUser(TARGETS[0], { isActive: false }, forged)
    const accepted = await patchUser(TARGETS[1], { isActive: false }, genuine)

    expect(refused.status).toBe(400)
    expect(accepted.status).toBe(200)
  })

  it.each([
    [
      'claims a longer life than any grant is given',
      (now: number) => ({ exp: now + 60 * 60 * 1000 }),
    ],
    [
      'claims to be issued in the future',
      (now: number) => ({ iat: now + 10 * 60 * 1000, exp: now + 12 * 60 * 1000 }),
    ],
    ['is for something else', () => ({ purpose: 'database' as never })],
  ])('is refused when a correctly signed grant %s', async (_name, change) => {
    const now = Date.now()
    const cookie = cookieOf({
      uid: ADMIN_ID,
      sid: 'session-A',
      purpose: 'admin-users',
      pca: 0,
      iat: now,
      exp: now + TTL_MS,
      ...change(now),
    })

    const response = await patchUser(TARGETS[0], { isActive: false }, cookie)

    expect(response.status).toBe(400)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('does not make up for wrong credentials in the same request', async () => {
    const cookie = await grantForAdmin()

    const response = await patchUser(
      TARGETS[0],
      { isActive: false, confirmPassword: 'not-the-password' },
      cookie,
    )

    expect(response.status).toBe(401)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })
})

describe('what the grant is not good for', () => {
  it('does not reset a password', async () => {
    const cookie = await grantForAdmin()
    const before = await user(TARGETS[0])

    const response = await patchUser(TARGETS[0], { password: 'Brand-New-Password-456' }, cookie)

    expect(response.status).toBe(400)
    expect(response.body).toEqual(REAUTH_REQUIRED)
    expect(await user(TARGETS[0])).toEqual(before)
  })

  it('does not reset a password slipped in next to a covered change', async () => {
    const cookie = await grantForAdmin()
    const before = await user(TARGETS[0])

    const response = await patchUser(
      TARGETS[0],
      { isActive: false, password: 'Brand-New-Password-456' },
      cookie,
    )

    expect(response.status).toBe(400)
    expect(await user(TARGETS[0])).toEqual(before)
  })

  it('does not delete a user', async () => {
    const cookie = await grantForAdmin()

    const response = await DELETE_USER(request('DELETE', {}, { cookie }), {
      params: Promise.resolve({ username: TARGETS[0] }),
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(REAUTH_REQUIRED)
    expect((await user(TARGETS[0])).isActive).toBe(true)
  })

  it('does not create a user', async () => {
    const cookie = await grantForAdmin()

    const response = await CREATE_USER(
      request(
        'POST',
        { username: 'punt456-grant-new', name: 'New', password: 'Brand-New-Password-456' },
        { cookie },
      ),
    )

    expect(response.status).toBe(400)
    expect(await db.user.count({ where: { username: 'punt456-grant-new' } })).toBe(0)
  })

  it("does not reset a user's two-factor authentication", async () => {
    const cookie = await grantForAdmin()

    const response = await RESET_USER_2FA(request('DELETE', {}, { cookie }), {
      params: Promise.resolve({ username: TOTP_ADMIN_ID }),
    })

    expect(response.status).toBe(400)
    expect((await user(TOTP_ADMIN_ID)).totpEnabled).toBe(true)
  })
})
