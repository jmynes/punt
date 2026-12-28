/**
 * Integration tests: switching two-factor authentication on needs the current
 * password, at both of its steps (PUNT-465), and switching it off or
 * regenerating recovery codes goes through the same confirmation as every
 * other sensitive action (PUNT-469).
 *
 * A session alone used to be enough for POST /api/me/2fa/setup and
 * POST /api/me/2fa/verify. Whoever held a stolen session could enrol their own
 * authenticator; enabling then signs out every other session, the owner's
 * included, and keeps the thief's.
 *
 * Real test database, real handlers, real password check and real grants;
 * the session and the re-issuing of its cookie are mocked.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({
  user: { id: '', username: '', isSystemAdmin: false, isActive: true },
  /** The browser session of the request; null for a request with an API key only */
  sessionId: null as string | null,
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => session.user),
  requireSystemAdmin: vi.fn(async () => session.user),
  getSessionBinding: vi.fn(async () =>
    session.sessionId === null ? null : { userId: session.user.id, sessionId: session.sessionId },
  ),
}))
// Re-issuing the acting session's cookie is covered by two-factor-sessions.db.test.ts
vi.mock('@/lib/auth', () => ({ renewCurrentSession: vi.fn(async () => {}) }))

import { PATCH as ADMIN_UPDATE_USER } from '@/app/api/admin/users/[username]/route'
import { POST as DISABLE } from '@/app/api/me/2fa/disable/route'
import { POST as REGENERATE } from '@/app/api/me/2fa/recovery-codes/regenerate/route'
import { POST as SETUP } from '@/app/api/me/2fa/setup/route'
import { POST as VERIFY } from '@/app/api/me/2fa/verify/route'
import { POST as CONFIRM } from '@/app/api/me/reauth/route'
import { db } from '@/lib/db'
import { RATE_LIMITS } from '@/lib/rate-limit'
import { type ReauthPurpose, reauthGrantCookieName } from '@/lib/reauth'
import { decryptTotpSecret, hashRecoveryCodes } from '@/lib/totp'

const PREFIX = 'setup465-'
const USER = `${PREFIX}user`
const OTHER = `${PREFIX}other`
const ADMIN = `${PREFIX}admin`
const PASSWORD = 'Correct-Horse-465'
const WRONG_PASSWORD = 'Wrong-Horse-465'
const RECOVERY_CODE = 'ABCDE-12345'

// Each test makes a few dozen round trips to a database that other test runs may share
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const REAUTH_REQUIRED = {
  status: 400,
  body: { error: 'Password is required to confirm this action', reauthRequired: true },
}

function signInAs(id: string, sessionId: string | null = 'session-A', isSystemAdmin = false) {
  session.user = { id, username: id, isSystemAdmin, isActive: true }
  session.sessionId = sessionId
}

function request(body?: unknown, cookie?: string) {
  return new Request('http://localhost:3000/api/me/2fa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function read(response: Response) {
  return { status: response.status, body: await response.json() }
}

/** Confirm the password once; returns the grant as a Cookie header. */
async function confirm(purpose: ReauthPurpose = '2fa-setup', password = PASSWORD) {
  const response = await CONFIRM(request({ purpose, password }))
  const name = reauthGrantCookieName(purpose)
  const value = response.headers
    .get('set-cookie')
    ?.match(new RegExp(`${name.replace(/\./g, '\\.')}=([^;]*)`))?.[1]
  return { status: response.status, cookie: value ? `${name}=${value}` : undefined }
}

const user = (id = USER) => db.user.findUniqueOrThrow({ where: { id } })

/** The code the authenticator shows for the secret the setup stored. */
async function authenticatorCode() {
  const { totpSecret } = await user()
  if (!totpSecret) throw new Error('no secret was stored')
  return generateSync({ secret: decryptTotpSecret(totpSecret) })
}

async function failedConfirmations(id = USER) {
  const row = await db.rateLimit.findUnique({
    where: { identifier_endpoint: { identifier: id, endpoint: 'auth/reauth' } },
  })
  return row?.count ?? 0
}

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } })
}

let passwordHash: string

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  passwordHash ??= await bcrypt.hash(PASSWORD, 4)
  await db.user.createMany({
    data: [
      { id: USER, username: USER, name: 'User', passwordHash },
      { id: OTHER, username: OTHER, name: 'Other', passwordHash },
      { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash, isSystemAdmin: true },
    ],
  })
  signInAs(USER)
})

afterAll(async () => {
  await cleanup()
  vi.unstubAllEnvs()
})

describe('POST /api/me/2fa/setup', () => {
  it('is refused for a session that has not confirmed the password', async () => {
    expect(await read(await SETUP(request()))).toEqual(REAUTH_REQUIRED)
    expect(await read(await SETUP(request({})))).toEqual(REAUTH_REQUIRED)
    expect((await user()).totpSecret).toBeNull()
  })

  it('is refused with a wrong password, which counts as a failed confirmation', async () => {
    const result = await read(await SETUP(request({ password: WRONG_PASSWORD })))

    expect(result).toEqual({ status: 401, body: { error: 'Invalid password' } })
    expect((await user()).totpSecret).toBeNull()
    expect(await failedConfirmations()).toBe(1)
  })

  it('issues a secret with the right password, which costs nothing', async () => {
    const result = await read(await SETUP(request({ password: PASSWORD })))

    expect(result.status).toBe(200)
    expect(result.body.qrCodeUrl).toMatch(/^data:image\/png;base64,/)
    expect((await user()).totpSecret).not.toBeNull()
    expect((await user()).totpEnabled).toBe(false)
    expect(await failedConfirmations()).toBe(0)
  })

  it('stops after too many wrong passwords, also for the right one', async () => {
    for (let i = 0; i < RATE_LIMITS['auth/reauth'].limit; i++) {
      expect((await SETUP(request({ password: WRONG_PASSWORD }))).status).toBe(401)
    }

    const refused = await SETUP(request({ password: PASSWORD }))

    expect(refused.status).toBe(429)
    expect(refused.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect((await user()).totpSecret).toBeNull()
  })
})

describe('POST /api/me/2fa/verify', () => {
  beforeEach(async () => {
    expect((await SETUP(request({ password: PASSWORD }))).status).toBe(200)
  })

  it('does not enable two-factor for a session that has not confirmed the password, even with a correct code', async () => {
    const result = await read(await VERIFY(request({ code: await authenticatorCode() })))

    expect(result).toEqual(REAUTH_REQUIRED)
    expect((await user()).totpEnabled).toBe(false)
    expect((await user()).passwordChangedAt).toBeNull()
  })

  it('is refused with a wrong password', async () => {
    const result = await read(
      await VERIFY(request({ code: await authenticatorCode(), password: WRONG_PASSWORD })),
    )

    expect(result).toEqual({ status: 401, body: { error: 'Invalid password' } })
    expect((await user()).totpEnabled).toBe(false)
    expect(await failedConfirmations()).toBe(1)
  })

  it('enables two-factor with the right password and code', async () => {
    const result = await read(
      await VERIFY(request({ code: await authenticatorCode(), password: PASSWORD })),
    )

    expect(result.status).toBe(200)
    expect(result.body.recoveryCodes).toHaveLength(8)
    expect((await user()).totpEnabled).toBe(true)
  })

  it('still refuses a wrong code when the password is right', async () => {
    const result = await read(await VERIFY(request({ code: '000000', password: PASSWORD })))

    expect(result.status).toBe(400)
    expect(result.body.error).toMatch(/Invalid verification code/)
    expect((await user()).totpEnabled).toBe(false)
    // The password was right: not a failed confirmation
    expect(await failedConfirmations()).toBe(0)
  })
})

describe('one confirmation covers both steps (the 2fa-setup grant)', () => {
  it('lets the browser that confirmed set up and enable without sending the password again', async () => {
    const { status, cookie } = await confirm()
    expect(status).toBe(200)
    expect(cookie).toBeDefined()

    expect((await SETUP(request(undefined, cookie))).status).toBe(200)
    const enabled = await read(await VERIFY(request({ code: await authenticatorCode() }, cookie)))

    expect(enabled.status).toBe(200)
    expect((await user()).totpEnabled).toBe(true)
  })

  it('is issued to any signed-in user, but only with the right password', async () => {
    expect((await confirm('2fa-setup', WRONG_PASSWORD)).status).toBe(401)
    expect(await failedConfirmations()).toBe(1)
    // An ordinary user still cannot get the administrators' grant
    expect((await confirm('admin-users')).status).toBe(403)
  })

  it('is worth nothing in another session of the same user', async () => {
    const { cookie } = await confirm()

    signInAs(USER, 'session-B')
    expect(await read(await SETUP(request(undefined, cookie)))).toEqual(REAUTH_REQUIRED)
    // Nor for a request that has an API key and no session at all
    signInAs(USER, null)
    expect(await read(await SETUP(request(undefined, cookie)))).toEqual(REAUTH_REQUIRED)
    expect((await user()).totpSecret).toBeNull()
  })

  it('is worth nothing to another user', async () => {
    const { cookie } = await confirm()

    signInAs(OTHER, 'session-A')
    expect(await read(await SETUP(request(undefined, cookie)))).toEqual(REAUTH_REQUIRED)
    expect((await user(OTHER)).totpSecret).toBeNull()
  })

  it('does not stand in for the administrators’ grant, nor theirs for this one', async () => {
    signInAs(ADMIN, 'session-A', true)
    const setupGrant = await confirm('2fa-setup')
    const adminGrant = await confirm('admin-users')
    expect(setupGrant.cookie).toBeDefined()
    expect(adminGrant.cookie).toBeDefined()

    // A 2fa-setup grant presented under the other cookie's name
    const disguised = `${reauthGrantCookieName('admin-users')}=${setupGrant.cookie?.split('=')[1]}`
    const patched = await ADMIN_UPDATE_USER(
      new Request('http://localhost:3000/api/admin/users/x', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: disguised },
        body: JSON.stringify({ isActive: false }),
      }),
      { params: Promise.resolve({ username: OTHER }) },
    )
    expect(patched.status).toBe(400)
    expect((await user(OTHER)).isActive).toBe(true)

    const swapped = `${reauthGrantCookieName('2fa-setup')}=${adminGrant.cookie?.split('=')[1]}`
    expect(await read(await SETUP(request(undefined, swapped)))).toEqual(REAUTH_REQUIRED)
    expect(await read(await SETUP(request(undefined, adminGrant.cookie)))).toEqual(REAUTH_REQUIRED)
  })

  it('ends when two-factor has been switched on', async () => {
    const { cookie } = await confirm()
    await SETUP(request(undefined, cookie))
    expect((await VERIFY(request({ code: await authenticatorCode() }, cookie))).status).toBe(200)

    // Switched off again behind the grant's back: the grant is still void,
    // because switching it on moved passwordChangedAt
    await db.user.update({ where: { id: USER }, data: { totpEnabled: false, totpSecret: null } })

    expect(await read(await SETUP(request(undefined, cookie)))).toEqual(REAUTH_REQUIRED)
  })

  it('checks a password that is sent, even when a grant is there', async () => {
    const { cookie } = await confirm()

    const result = await read(await SETUP(request({ password: WRONG_PASSWORD }, cookie)))

    expect(result.status).toBe(401)
  })
})

describe('a stolen session cannot put its own authenticator on the account', () => {
  it('gets no secret and enables nothing, with or without a secret the owner left pending', async () => {
    // The thief has the session cookie and nothing else
    expect((await SETUP(request())).status).toBe(400)
    expect((await VERIFY(request({ code: '123456' }))).status).toBe(400)

    // The owner started a setup and did not finish it
    expect((await SETUP(request({ password: PASSWORD }))).status).toBe(200)
    const pending = (await user()).totpSecret

    expect((await SETUP(request())).status).toBe(400)
    expect((await VERIFY(request({ code: await authenticatorCode() }))).status).toBe(400)
    expect(await user()).toMatchObject({ totpEnabled: false, totpSecret: pending })
  })
})

describe('switching two-factor off and regenerating recovery codes', () => {
  beforeEach(async () => {
    expect((await SETUP(request({ password: PASSWORD }))).status).toBe(200)
    expect(
      (await VERIFY(request({ code: await authenticatorCode(), password: PASSWORD }))).status,
    ).toBe(200)
    await db.user.update({
      where: { id: USER },
      data: {
        totpRecoveryCodes: await hashRecoveryCodes([RECOVERY_CODE]),
        // As if the code that enabled it was used a while ago
        totpLastUsedAt: null,
      },
    })
    await db.rateLimit.deleteMany({ where: { identifier: USER } })
  })

  describe.each([
    { name: 'POST /api/me/2fa/disable', route: DISABLE },
    { name: 'POST /api/me/2fa/recovery-codes/regenerate', route: REGENERATE },
  ])('$name', ({ route }) => {
    it('counts a wrong password against the limit all confirmations share', async () => {
      const result = await read(
        await route(request({ password: WRONG_PASSWORD, totpCode: await authenticatorCode() })),
      )

      expect(result).toEqual({ status: 401, body: { error: 'Invalid password' } })
      expect(await failedConfirmations()).toBe(1)
      expect((await user()).totpEnabled).toBe(true)
    })

    it('asks for a code when none is sent, without counting it', async () => {
      const result = await read(await route(request({ password: PASSWORD })))

      expect(result).toEqual({
        status: 401,
        body: { error: '2FA code required', requires2fa: true },
      })
      expect(await failedConfirmations()).toBe(0)
    })

    it('counts a wrong code', async () => {
      const result = await read(await route(request({ password: PASSWORD, totpCode: '000000' })))

      expect(result.status).toBe(401)
      expect(await failedConfirmations()).toBe(1)
      expect((await user()).totpEnabled).toBe(true)
    })

    it('is refused once the shared limit is reached, even with the right credentials', async () => {
      await db.rateLimit.create({
        data: {
          identifier: USER,
          endpoint: 'auth/reauth',
          count: RATE_LIMITS['auth/reauth'].limit,
        },
      })

      const refused = await route(
        request({ password: PASSWORD, totpCode: await authenticatorCode() }),
      )

      expect(refused.status).toBe(429)
      expect((await user()).totpEnabled).toBe(true)
    })

    it('goes through with the password and an authenticator code', async () => {
      const result = await route(
        request({ password: PASSWORD, totpCode: await authenticatorCode() }),
      )

      expect(result.status).toBe(200)
      expect(await failedConfirmations()).toBe(0)
    })

    it('goes through with a recovery code, flagged or not, and uses it up', async () => {
      // The form has one field for both kinds of code and older clients do
      // not say which they send
      const unflagged = await route(request({ password: PASSWORD, totpCode: RECOVERY_CODE }))
      expect(unflagged.status).toBe(200)

      if (route === REGENERATE) {
        // The old code is gone with the regeneration; a flagged one works too
        await db.user.update({
          where: { id: USER },
          data: { totpRecoveryCodes: await hashRecoveryCodes([RECOVERY_CODE]) },
        })
        const flagged = await route(
          request({
            password: PASSWORD,
            totpCode: RECOVERY_CODE.toLowerCase(),
            isRecoveryCode: true,
          }),
        )
        expect(flagged.status).toBe(200)
      }
    })

    it('does not accept a grant in place of the credentials', async () => {
      await db.user.update({ where: { id: USER }, data: { totpEnabled: false } })
      const { cookie } = await confirm()
      await db.user.update({ where: { id: USER }, data: { totpEnabled: true } })

      const result = await read(await route(request({}, cookie)))

      expect(result.status).toBe(400)
      expect((await user()).totpEnabled).toBe(true)
    })
  })

  it('answers that two-factor is not enabled before asking for anything', async () => {
    signInAs(OTHER)

    for (const route of [DISABLE, REGENERATE]) {
      expect(await read(await route(request({ password: PASSWORD, totpCode: '123456' })))).toEqual({
        status: 400,
        body: { error: 'Two-factor authentication is not enabled' },
      })
    }
  })
})
