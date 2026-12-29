/**
 * Integration tests: switching two-factor authentication on or off signs out
 * the user's other sessions and keeps the one that did it (PUNT-460).
 *
 * Real test database, real routes, real jwt callback from auth.ts. Auth.js
 * itself is replaced by a stub that hands back the config it was given; its
 * `unstable_update()` does what the real one does for a route handler: run the
 * jwt callback, with trigger "update", on the session cookie of the request
 * being handled and write the result back to that cookie.
 */

import bcrypt from 'bcryptjs'
import { generateSync } from 'otplib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Token = Record<string, unknown>
type JwtCallback = (params: {
  token: Token
  user?: { id: string; passwordChangedAt?: number }
  trigger?: string
  session?: unknown
}) => Promise<Token>

const authJs = vi.hoisted(() => ({
  config: null as { callbacks: { jwt: unknown } } | null,
  /** The session cookie of the request being handled; null for a request without one */
  requestCookie: null as Record<string, unknown> | null,
  /** The user the request is authenticated as */
  userId: '',
}))

vi.mock('next-auth', () => {
  class CredentialsSignin extends Error {
    code = 'credentials'
  }
  return {
    CredentialsSignin,
    default: (config: { callbacks: { jwt: unknown } }) => {
      authJs.config = config
      return {
        handlers: {},
        auth: vi.fn(),
        signIn: vi.fn(),
        signOut: vi.fn(),
        unstable_update: async (data: unknown) => {
          if (!authJs.requestCookie) return null
          const jwt = config.callbacks.jwt as (params: unknown) => Promise<Record<string, unknown>>
          authJs.requestCookie = await jwt({
            token: { ...authJs.requestCookie },
            trigger: 'update',
            session: data,
          })
          return null
        },
      }
    },
  }
})

vi.mock('next-auth/providers/credentials', () => ({
  default: (options: unknown) => options,
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => ({ id: authJs.userId })),
  requireSystemAdmin: vi.fn(async () => ({ id: authJs.userId })),
}))

// `after()` needs a running request. With `hold` set it collects the tasks so a
// test can see what happens before and after the response; otherwise it fails
// the way the real one does outside a request.
const response = vi.hoisted(() => ({ hold: false, afterTasks: [] as Array<() => void> }))

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => void) => {
    if (!response.hold) throw new Error('`after` was called outside a request scope')
    response.afterTasks.push(task)
  },
}))

import { DELETE as ADMIN_RESET_2FA } from '@/app/api/admin/users/[username]/2fa/route'
import { POST as DISABLE_2FA } from '@/app/api/me/2fa/disable/route'
import { POST as ENABLE_2FA } from '@/app/api/me/2fa/verify/route'
import '@/lib/auth'
import { db } from '@/lib/db'
import { projectEvents, type UserEvent } from '@/lib/events'
import { updateUserAndEndOtherSessions } from '@/lib/session-renewal'
import { encryptTotpSecret, generateTotpSecret } from '@/lib/totp'

const USER_ID = 'punt460-2fa-user'
const USERNAME = 'punt460-2fa-user'
const ADMIN_ID = 'punt460-2fa-admin'
const PASSWORD = 'Correct-Horse-460'
const TAB_ID = 'acting-tab'

// Each test makes a few dozen round trips to a database that other test runs may share
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

let totpSecret: string
let received: UserEvent[]
let unsubscribe: () => void

function jwtCallback(params: Parameters<JwtCallback>[0]) {
  const jwt = authJs.config?.callbacks.jwt
  if (!jwt) throw new Error('auth.ts did not register a jwt callback')
  return (jwt as JwtCallback)({ ...params, token: { ...params.token } })
}

/** A session of the user: what a browser holds after signing in now. */
async function signIn(userId = USER_ID): Promise<Token> {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId } })
  return jwtCallback({
    token: { sub: userId },
    user: { id: userId, passwordChangedAt: user.passwordChangedAt?.getTime() ?? 0 },
    trigger: 'signIn',
  })
}

/** Whether the server accepts a session on its next request (auth() in a route handler). */
async function isAccepted(cookie: Token | null): Promise<boolean> {
  if (!cookie) return false
  const token = await jwtCallback({ token: cookie })
  return token.id !== undefined && token.invalidated !== true
}

function post(body: unknown, tabId: string | null = TAB_ID) {
  return new Request('http://localhost/api/me/2fa', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tabId && { 'X-Tab-Id': tabId }) },
    body: JSON.stringify(body),
  })
}

/** The request comes from the browser that holds `cookie`. */
function actingAs(cookie: Token | null, userId = USER_ID) {
  authJs.userId = userId
  authJs.requestCookie = cookie
}

const code = () => generateSync({ secret: totpSecret })

async function setTwoFactor(enabled: boolean) {
  await db.user.update({ where: { id: USER_ID }, data: { totpEnabled: enabled } })
}

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { in: [USER_ID, USERNAME, ADMIN_ID] } } })
  await db.user.deleteMany({ where: { id: { in: [USER_ID, ADMIN_ID] } } })
}

beforeEach(async () => {
  vi.stubEnv('AUTH_SECRET', 'test-auth-secret-value')
  await cleanup()
  totpSecret = generateTotpSecret()
  const passwordHash = await bcrypt.hash(PASSWORD, 4)
  await db.user.createMany({
    data: [
      {
        id: USER_ID,
        username: USERNAME,
        name: 'Two Factor User',
        passwordHash,
        // As left by POST /api/me/2fa/setup: a secret, not yet enabled
        totpSecret: encryptTotpSecret(totpSecret),
        totpEnabled: false,
      },
      { id: ADMIN_ID, username: ADMIN_ID, name: 'Admin', passwordHash, isSystemAdmin: true },
    ],
  })
  response.hold = false
  response.afterTasks = []
  received = []
  unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))
})

afterEach(async () => {
  unsubscribe()
  await cleanup()
  vi.unstubAllEnvs()
})

describe('POST /api/me/2fa/verify (enable)', () => {
  it('signs out the other sessions at once and keeps the one that enabled it', async () => {
    const acting = await signIn()
    const other = await signIn()
    expect(await isAccepted(other)).toBe(true)

    actingAs(acting)
    const result = await ENABLE_2FA(post({ code: code(), password: PASSWORD }))

    expect(result.status).toBe(200)
    expect((await result.json()).recoveryCodes).toHaveLength(8)
    const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
    expect(user.totpEnabled).toBe(true)
    expect(user.passwordChangedAt).not.toBeNull()

    // A session that signed in with the password alone is refused from now on
    expect(await isAccepted(other)).toBe(false)
    // The acting browser got a new cookie in the response, and it is accepted
    expect(authJs.requestCookie).not.toBe(acting)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(authJs.requestCookie).toMatchObject({
      id: USER_ID,
      passwordChangedAt: user.passwordChangedAt?.getTime(),
    })
    // The cookie it had before is as dead as the other session's
    expect(await isAccepted(acting)).toBe(false)
    // Signing in again (now with the second factor) works
    expect(await isAccepted(await signIn())).toBe(true)
  })

  it('tells the user’s tabs to check their session, naming the tab that asked', async () => {
    actingAs(await signIn())

    await ENABLE_2FA(post({ code: code(), password: PASSWORD }))

    expect(received).toEqual([
      expect.objectContaining({
        type: 'user.updated',
        userId: USER_ID,
        tabId: TAB_ID,
        changes: { totpEnabled: true, sessionInvalidated: true },
      }),
    ])
  })

  it('sends that notice only after the response, which carries the new cookie', async () => {
    response.hold = true
    const closeStream = vi.fn()
    const unregister = projectEvents.registerStream({ userId: USER_ID, close: closeStream })
    actingAs(await signIn())

    const result = await ENABLE_2FA(post({ code: code(), password: PASSWORD }))

    // The response exists; nothing has been announced and no stream was closed
    expect(result.status).toBe(200)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(received).toEqual([])
    expect(closeStream).not.toHaveBeenCalled()

    expect(response.afterTasks).toHaveLength(1)
    for (const task of response.afterTasks) task()

    expect(received).toHaveLength(1)
    expect(received[0].changes).toEqual({ totpEnabled: true, sessionInvalidated: true })
    expect(closeStream).toHaveBeenCalledTimes(1)
    unregister()
  })

  it('changes nothing when the code is wrong', async () => {
    const acting = await signIn()
    const other = await signIn()
    actingAs(acting)

    const result = await ENABLE_2FA(post({ code: '000000', password: PASSWORD }))

    expect(result.status).toBe(400)
    const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
    expect(user.totpEnabled).toBe(false)
    expect(user.passwordChangedAt).toBeNull()
    expect(authJs.requestCookie).toBe(acting)
    expect(await isAccepted(acting)).toBe(true)
    expect(await isAccepted(other)).toBe(true)
    expect(received).toEqual([])
  })

  it('still enables two-factor for a request that has no session cookie (API key)', async () => {
    const other = await signIn()
    actingAs(null)

    const result = await ENABLE_2FA(post({ code: code(), password: PASSWORD }))

    expect(result.status).toBe(200)
    expect((await result.json()).recoveryCodes).toHaveLength(8)
    expect(await isAccepted(other)).toBe(false)
  })

  it('does not let another session ride on the acting request’s renewal', async () => {
    // The other session asks Auth.js to "update" its session (POST
    // /api/auth/session) right after the change, with a body of its choosing
    const acting = await signIn()
    const other = await signIn()
    actingAs(acting)
    await ENABLE_2FA(post({ code: code(), password: PASSWORD }))
    const renewed = authJs.requestCookie as Token

    const attempt = await jwtCallback({
      token: other,
      trigger: 'update',
      session: {
        signedInAt: renewed.signedInAt,
        passwordChangedAt: renewed.passwordChangedAt,
        user: { id: USER_ID },
      },
    })

    expect(attempt).toMatchObject({ invalidated: true })
    expect(attempt.id).toBeUndefined()
    expect(await isAccepted(attempt)).toBe(false)
  })
})

describe('POST /api/me/2fa/disable', () => {
  beforeEach(async () => {
    await setTwoFactor(true)
  })

  it('signs out the other sessions at once and keeps the one that disabled it', async () => {
    const acting = await signIn()
    const other = await signIn()

    actingAs(acting)
    const result = await DISABLE_2FA(post({ password: PASSWORD, totpCode: code() }))

    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ disabled: true })
    const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
    expect(user).toMatchObject({ totpEnabled: false, totpSecret: null, totpLastUsedAt: null })
    expect(user.passwordChangedAt).not.toBeNull()

    expect(await isAccepted(other)).toBe(false)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(await isAccepted(acting)).toBe(false)
    expect(received).toEqual([
      expect.objectContaining({
        type: 'user.updated',
        userId: USER_ID,
        tabId: TAB_ID,
        changes: { totpEnabled: false, sessionInvalidated: true },
      }),
    ])
  })

  it('sends the notice only after the response', async () => {
    response.hold = true
    actingAs(await signIn())

    const result = await DISABLE_2FA(post({ password: PASSWORD, totpCode: code() }))

    expect(result.status).toBe(200)
    expect(received).toEqual([])
    for (const task of response.afterTasks) task()
    expect(received).toHaveLength(1)
  })

  it.each([
    {
      what: 'the password is wrong',
      body: () => ({ password: 'Wrong-Password-460', totpCode: code() }),
    },
    { what: 'the code is wrong', body: () => ({ password: PASSWORD, totpCode: '000000' }) },
  ])('changes nothing when $what', async ({ body }) => {
    const acting = await signIn()
    const other = await signIn()
    actingAs(acting)

    const result = await DISABLE_2FA(post(body()))

    expect(result.status).toBe(401)
    const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
    expect(user.totpEnabled).toBe(true)
    expect(user.passwordChangedAt).toBeNull()
    expect(await isAccepted(acting)).toBe(true)
    expect(await isAccepted(other)).toBe(true)
    expect(received).toEqual([])
  })

  // What a second request gets when two of them race and the other one won:
  // a true answer about the account, and no further change
  it('answers that two-factor is not enabled, and signs nobody out, once it is already off', async () => {
    await setTwoFactor(false)
    const acting = await signIn()
    const other = await signIn()
    actingAs(acting)

    const result = await DISABLE_2FA(post({ password: PASSWORD, totpCode: '123456' }))

    expect(result.status).toBe(400)
    expect(await result.json()).toEqual({ error: 'Two-factor authentication is not enabled' })
    const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
    expect(user.passwordChangedAt).toBeNull()
    expect(await isAccepted(acting)).toBe(true)
    expect(await isAccepted(other)).toBe(true)
    expect(received).toEqual([])
  })

  it('keeps the acting session through enabling and then disabling', async () => {
    await setTwoFactor(false)
    const other = await signIn()
    actingAs(await signIn())

    expect((await ENABLE_2FA(post({ code: code(), password: PASSWORD }))).status).toBe(200)
    const between = await signIn()
    const disabled = await DISABLE_2FA(post({ password: PASSWORD, totpCode: code() }))

    expect(disabled.status).toBe(200)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(await isAccepted(other)).toBe(false)
    expect(await isAccepted(between)).toBe(false)
  })
})

describe('DELETE /api/admin/users/[username]/2fa (admin reset)', () => {
  it('signs out every session of the user and tells their tabs', async () => {
    await setTwoFactor(true)
    const first = await signIn()
    const second = await signIn()
    const admin = await signIn(ADMIN_ID)

    actingAs(admin, ADMIN_ID)
    const result = await ADMIN_RESET_2FA(
      new Request(`http://localhost/api/admin/users/${USERNAME}/2fa`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
        body: JSON.stringify({ password: PASSWORD }),
      }),
      { params: Promise.resolve({ username: USERNAME }) },
    )

    expect(result.status).toBe(200)
    expect((await db.user.findUniqueOrThrow({ where: { id: USER_ID } })).totpEnabled).toBe(false)
    expect(await isAccepted(first)).toBe(false)
    expect(await isAccepted(second)).toBe(false)
    // The administrator's own session is not the user's
    expect(await isAccepted(admin)).toBe(true)
    expect(received).toEqual([
      expect.objectContaining({
        userId: USER_ID,
        tabId: TAB_ID,
        changes: { totpEnabled: false, sessionInvalidated: true },
      }),
    ])
  })
})

describe('DELETE /api/admin/users/[username]/2fa by administrators for themselves', () => {
  function resetOwn(body: Record<string, unknown>) {
    return ADMIN_RESET_2FA(
      new Request(`http://localhost/api/admin/users/${ADMIN_ID}/2fa`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ username: ADMIN_ID }) },
    )
  }

  beforeEach(async () => {
    await db.user.update({
      where: { id: ADMIN_ID },
      data: { totpEnabled: true, totpSecret: encryptTotpSecret(totpSecret) },
    })
  })

  it('keeps the session that asked and signs out the administrator’s other sessions', async () => {
    const acting = await signIn(ADMIN_ID)
    const other = await signIn(ADMIN_ID)
    actingAs(acting, ADMIN_ID)

    const result = await resetOwn({ password: PASSWORD, totpCode: code() })

    expect(result.status).toBe(200)
    const admin = await db.user.findUniqueOrThrow({ where: { id: ADMIN_ID } })
    expect(admin).toMatchObject({ totpEnabled: false, totpSecret: null, totpLastUsedAt: null })
    expect(admin.passwordChangedAt).not.toBeNull()

    // Whoever else was signed in as this administrator is out
    expect(await isAccepted(other)).toBe(false)
    // The browser that asked got a new cookie in the response, and it is accepted
    expect(authJs.requestCookie).not.toBe(acting)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(authJs.requestCookie).toMatchObject({
      id: ADMIN_ID,
      passwordChangedAt: admin.passwordChangedAt?.getTime(),
    })
    // The cookie it had before is as dead as the other session's
    expect(await isAccepted(acting)).toBe(false)
    expect(received).toEqual([
      expect.objectContaining({
        userId: ADMIN_ID,
        tabId: TAB_ID,
        changes: { totpEnabled: false, sessionInvalidated: true },
      }),
    ])
  })

  it('tells the administrator’s tabs only after the response, which carries the new cookie', async () => {
    response.hold = true
    actingAs(await signIn(ADMIN_ID), ADMIN_ID)

    const result = await resetOwn({ password: PASSWORD, totpCode: code() })

    expect(result.status).toBe(200)
    expect(await isAccepted(authJs.requestCookie)).toBe(true)
    expect(received).toEqual([])
    expect(response.afterTasks).toHaveLength(1)
    for (const task of response.afterTasks) task()
    expect(received).toHaveLength(1)
  })

  it('changes nothing and keeps every session when the code is wrong', async () => {
    const acting = await signIn(ADMIN_ID)
    const other = await signIn(ADMIN_ID)
    actingAs(acting, ADMIN_ID)

    const result = await resetOwn({ password: PASSWORD, totpCode: '000000' })

    expect(result.status).toBe(401)
    expect((await db.user.findUniqueOrThrow({ where: { id: ADMIN_ID } })).totpEnabled).toBe(true)
    expect(authJs.requestCookie).toBe(acting)
    expect(await isAccepted(acting)).toBe(true)
    expect(await isAccepted(other)).toBe(true)
  })

  it('still signs out another user everywhere, without waiting for the response', async () => {
    // Resetting somebody else's is unchanged: none of their sessions is kept
    await setTwoFactor(true)
    response.hold = true
    const theirs = await signIn()
    const admin = await signIn(ADMIN_ID)
    actingAs(admin, ADMIN_ID)

    const result = await ADMIN_RESET_2FA(
      new Request(`http://localhost/api/admin/users/${USERNAME}/2fa`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
        body: JSON.stringify({ password: PASSWORD, totpCode: code() }),
      }),
      { params: Promise.resolve({ username: USERNAME }) },
    )

    expect(result.status).toBe(200)
    expect(await isAccepted(theirs)).toBe(false)
    expect(authJs.requestCookie).toBe(admin)
    expect(await isAccepted(admin)).toBe(true)
    expect(response.afterTasks).toEqual([])
    expect(received).toHaveLength(1)
  })
})

describe('updateUserAndEndOtherSessions()', () => {
  it('moves passwordChangedAt to a new, later value every time, even within one millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const first = await updateUserAndEndOtherSessions(USER_ID, { totpEnabled: true })
      const second = await updateUserAndEndOtherSessions(USER_ID, { totpEnabled: false })

      expect(first.from).toBe(0)
      expect(second.from).toBe(first.to)
      // Tokens are matched against the value: the same one twice would leave
      // the sessions that the first change signed out valid after the second
      expect(second.to).toBeGreaterThan(first.to)
      const user = await db.user.findUniqueOrThrow({ where: { id: USER_ID } })
      expect(user.passwordChangedAt?.getTime()).toBe(second.to)
      expect(user.totpEnabled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports exactly the value it replaced when two changes run at the same moment', async () => {
    const [a, b] = await Promise.all([
      updateUserAndEndOtherSessions(USER_ID, { totpEnabled: true }),
      updateUserAndEndOtherSessions(USER_ID, { totpEnabled: true }),
    ])

    // One of them ran second and saw the other's value as the one it replaced
    const [first, second] = a.from === 0 ? [a, b] : [b, a]
    expect(first.from).toBe(0)
    expect(second.from).toBe(first.to)
    expect(second.to).toBeGreaterThan(first.to)
  })
})
