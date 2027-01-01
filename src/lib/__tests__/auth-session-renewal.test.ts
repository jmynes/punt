/**
 * Keeping the acting session through a change that signs every other session
 * out (PUNT-460): the jwt callback in auth.ts, `renewCurrentSession()` and the
 * renewal scope in session-renewal.ts.
 *
 * Switching two-factor authentication on or off moves the user's
 * passwordChangedAt, which invalidates every token. The request that made the
 * change then has its own cookie re-issued, once, by the server. Nothing a
 * client sends can do the same: these tests drive the callback the way
 * Auth.js does for
 *
 * - a normal request (`auth()` in a route handler),
 * - GET /api/auth/session,
 * - POST /api/auth/session, the client-triggered update (`useSession().update()`),
 *   whose `session` argument is whatever the client put in the request body,
 * - `unstable_update()`, the server-side update `renewCurrentSession()` uses.
 */

import type { NextAuthConfig, Session } from 'next-auth'
import { decode, encode, type JWT } from 'next-auth/jwt'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Callbacks = NonNullable<NextAuthConfig['callbacks']>
type JwtParams = { token: JWT; user?: unknown; trigger?: string; session?: unknown }

const harness = vi.hoisted(() => ({
  config: undefined as unknown,
  /** Stands in for Auth.js's unstable_update(); set by the tests */
  unstableUpdate: undefined as undefined | ((data: unknown) => Promise<unknown>),
}))

vi.mock('next-auth', () => {
  class CredentialsSignin extends Error {
    code = 'credentials'
  }
  return {
    CredentialsSignin,
    default: (config: unknown) => {
      harness.config = config
      return {
        handlers: {},
        auth: vi.fn(),
        signIn: vi.fn(),
        signOut: vi.fn(),
        unstable_update: (data: unknown) => {
          if (!harness.unstableUpdate) throw new Error('unstable_update is not set up')
          return harness.unstableUpdate(data)
        },
      }
    },
  }
})

// The jwt callback reads the user through loadSessionUser (one query with the
// session's revocation record, covered by session-revocation.db.test.ts).
// Here that read is the mocked user lookup below.
vi.mock('@/lib/session-user', () => ({
  loadSessionUser: async (userId: string) => {
    const { db } = await import('@/lib/db')
    return { user: await db.user.findUnique({ where: { id: userId } }), revoked: false }
  },
}))

vi.mock('@/lib/db', () => ({
  db: { user: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn() } },
}))

import { renewCurrentSession } from '@/lib/auth'
import { db } from '@/lib/db'
import { type SessionRenewal, withSessionRenewal } from '@/lib/session-renewal'

const mockFindUnique = vi.mocked(db.user.findUnique) as unknown as ReturnType<typeof vi.fn>

const SECRET = 'test-secret-for-session-renewal'
const SALT = 'authjs.session-token'
const USER_ID = 'user-1'
const OTHER_USER_ID = 'user-2'
const START = new Date('2026-12-28T10:00:00.000Z')

interface DbUser {
  id: string
  username: string
  email: string | null
  name: string
  avatar: string | null
  avatarColor: string | null
  isSystemAdmin: boolean
  isActive: boolean
  passwordChangedAt: Date | null
}

let users: Record<string, DbUser>

function callbacks(): Required<Pick<Callbacks, 'jwt' | 'session'>> {
  const config = harness.config as NextAuthConfig
  if (!config.callbacks?.jwt || !config.callbacks.session) {
    throw new Error('auth.ts did not register jwt/session callbacks')
  }
  return { jwt: config.callbacks.jwt, session: config.callbacks.session }
}

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms)
}

/** Encode and decode a token as Auth.js does when it writes the session cookie. */
async function reissue(token: JWT): Promise<JWT> {
  const cookie = await encode({ token, secret: SECRET, salt: SALT })
  const decoded = await decode({ token: cookie, secret: SECRET, salt: SALT })
  if (!decoded) throw new Error('cookie did not decode')
  return decoded
}

function runJwt(params: JwtParams): Promise<JWT | null> {
  const jwt = callbacks().jwt as unknown as (params: JwtParams) => Promise<JWT | null>
  return jwt({ ...params, token: { ...params.token } })
}

async function sessionUserId(token: JWT | null): Promise<string | null> {
  if (token === null) return null
  const session = callbacks().session as unknown as (params: {
    session: { user: { name?: string | null; email?: string | null }; expires: string }
    token: JWT
  }) => Promise<Session | null>
  const result = await session({
    session: {
      user: { name: token.name, email: token.email },
      expires: new Date(Date.now() + 86_400_000).toISOString(),
    },
    token,
  })
  return result?.user?.id ?? null
}

/** Sign in as authorize() reports it: with the passwordChangedAt the password was checked against. */
async function signIn(userId = USER_ID): Promise<JWT> {
  const token = await runJwt({
    token: { name: 'Test User', email: null, sub: userId },
    user: {
      id: userId,
      name: 'Test User',
      email: null,
      passwordChangedAt: users[userId].passwordChangedAt?.getTime() ?? 0,
    },
    trigger: 'signIn',
  })
  if (!token) throw new Error('sign-in did not produce a token')
  return reissue(token)
}

/** A normal API request: auth() decides from the cookie; the proxy re-issues it unchanged. */
async function apiRequest(cookie: JWT): Promise<{ userId: string | null; cookie: JWT }> {
  return {
    userId: await sessionUserId(await runJwt({ token: cookie })),
    cookie: await reissue(cookie),
  }
}

/** GET or POST /api/auth/session: what the jwt callback returns becomes the cookie. */
async function sessionEndpoint(
  cookie: JWT,
  update?: { session: unknown },
): Promise<{ userId: string | null; cookie: JWT }> {
  const token = await runJwt({
    token: cookie,
    ...(update && { trigger: 'update', session: update.session }),
  })
  if (token === null) throw new Error('the jwt callback never returns null here')
  return { userId: await sessionUserId(token), cookie: await reissue(token) }
}

/**
 * What a route does when it switches two-factor on or off: move
 * passwordChangedAt (updateUserAndEndOtherSessions) and say what it replaced.
 */
function endOtherSessions(userId = USER_ID): SessionRenewal {
  const from = users[userId].passwordChangedAt?.getTime() ?? 0
  const to = Math.max(Date.now(), from + 1)
  users[userId].passwordChangedAt = new Date(to)
  return { userId, from, to }
}

/**
 * The request that made the change. `unstable_update()` runs the jwt callback
 * on the cookie that request carries and writes the result back to it.
 */
async function renewAsActingRequest(cookie: JWT, renewal: SessionRenewal): Promise<JWT> {
  let written = cookie
  harness.unstableUpdate = async (data) => {
    written = (await sessionEndpoint(cookie, { session: data })).cookie
    return null
  }
  await renewCurrentSession(renewal)
  return written
}

describe('keeping the acting session when the others are signed out (PUNT-460)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(START)
    harness.unstableUpdate = undefined
    mockFindUnique.mockReset()
    const user = (id: string): DbUser => ({
      id,
      username: id,
      email: null,
      name: 'Test User',
      avatar: null,
      avatarColor: null,
      isSystemAdmin: false,
      isActive: true,
      passwordChangedAt: null,
    })
    users = { [USER_ID]: user(USER_ID), [OTHER_USER_ID]: user(OTHER_USER_ID) }
    mockFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      users[where.id] ? { ...users[where.id] } : null,
    )
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('after two-factor authentication is switched on or off', () => {
    it('rejects every other session of the user, at once and for good', async () => {
      const acting = await signIn()
      advance(1000)
      let other = await signIn()
      expect((await apiRequest(other)).userId).toBe(USER_ID)

      advance(60_000)
      await renewAsActingRequest(acting, endOtherSessions())

      // The very next request of the other session, and each one after it
      for (let request = 1; request <= 4; request++) {
        advance(500)
        const next = await apiRequest(other)
        expect(next.userId, `request ${request}`).toBeNull()
        other = next.cookie
      }
      const viaSessionEndpoint = await sessionEndpoint(other)
      expect(viaSessionEndpoint.userId).toBeNull()
      expect(viaSessionEndpoint.cookie).toMatchObject({ invalidated: true })
    })

    it('keeps the session that made the change', async () => {
      let acting = await signIn()
      advance(60_000)

      const renewal = endOtherSessions()
      acting = await renewAsActingRequest(acting, renewal)

      expect(acting).not.toHaveProperty('invalidated')
      expect(acting.id).toBe(USER_ID)
      // Stamped with what it is now valid against
      expect(acting.passwordChangedAt).toBe(renewal.to)
      expect(acting.signedInAt).toBeGreaterThanOrEqual(renewal.to)
      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(acting)
        expect(next.userId, `request ${request}`).toBe(USER_ID)
        acting = next.cookie
      }
      expect((await sessionEndpoint(acting)).userId).toBe(USER_ID)
    })

    it('does not keep a copy of the acting session’s old cookie', async () => {
      // The cookie as it was before the change, wherever it is replayed from
      const before = await signIn()
      advance(60_000)

      const after = await renewAsActingRequest(before, endOtherSessions())

      expect((await apiRequest(after)).userId).toBe(USER_ID)
      expect((await apiRequest(before)).userId).toBeNull()
      expect((await sessionEndpoint(before)).userId).toBeNull()
    })

    it('signs the kept session out like any other when the password changes later', async () => {
      let acting = await signIn()
      advance(60_000)
      acting = await renewAsActingRequest(acting, endOtherSessions())

      advance(60_000)
      users[USER_ID].passwordChangedAt = new Date()

      advance(1000)
      expect((await apiRequest(acting)).userId).toBeNull()
    })

    it('keeps the acting session through a second change (on, then off again)', async () => {
      let acting = await signIn()
      const other = await signIn()

      advance(60_000)
      acting = await renewAsActingRequest(acting, endOtherSessions())
      advance(60_000)
      const signedInBetween = await signIn()
      advance(60_000)
      acting = await renewAsActingRequest(acting, endOtherSessions())

      expect((await apiRequest(acting)).userId).toBe(USER_ID)
      expect((await apiRequest(other)).userId).toBeNull()
      expect((await apiRequest(signedInBetween)).userId).toBeNull()
    })

    it('keeps an acting session whose token predates the passwordChangedAt claim', async () => {
      const { passwordChangedAt: _claim, ...legacy } = await signIn()
      const acting = await reissue(legacy)
      expect(acting).not.toHaveProperty('passwordChangedAt')
      advance(60_000)

      const renewal = endOtherSessions()
      const renewed = await renewAsActingRequest(acting, renewal)

      expect(renewed.passwordChangedAt).toBe(renewal.to)
      expect((await apiRequest(renewed)).userId).toBe(USER_ID)
    })
  })

  describe('a client cannot renew a session itself', () => {
    it('gains nothing from a client-triggered update, whatever it sends', async () => {
      const acting = await signIn()
      const intruder = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()
      await renewAsActingRequest(acting, renewal)

      // POST /api/auth/session with a body of the caller's choosing
      for (const session of [
        {},
        { signedInAt: Date.now() + 1000, passwordChangedAt: renewal.to },
        { renewal },
        { user: { id: USER_ID }, renewal, trigger: 'update', invalidated: false },
      ]) {
        const result = await sessionEndpoint(intruder, { session })
        expect(result.userId).toBeNull()
        expect(result.cookie).toMatchObject({ invalidated: true })
      }
      expect((await apiRequest(intruder)).userId).toBeNull()
    })

    it('still lets a valid session refresh itself (profile changes use the same update)', async () => {
      const cookie = await signIn()
      advance(5000)

      const refreshed = await sessionEndpoint(cookie, { session: {} })

      expect(refreshed.userId).toBe(USER_ID)
      expect(refreshed.cookie.signedInAt).toBe(cookie.signedInAt)
      expect(refreshed.cookie.passwordChangedAt).toBe(cookie.passwordChangedAt)
    })

    it('does not revive a cookie that was already marked invalidated', async () => {
      const acting = await signIn()
      let intruder = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()
      await renewAsActingRequest(acting, renewal)
      intruder = (await sessionEndpoint(intruder)).cookie
      expect(intruder).toMatchObject({ invalidated: true })

      // Even inside the server's own renewal, an invalidated token stays invalidated
      const renewed = await renewAsActingRequest(intruder, renewal)

      expect(renewed).toMatchObject({ invalidated: true })
      expect((await apiRequest(renewed)).userId).toBeNull()
    })
  })

  describe('the renewal the server grants', () => {
    it('is honoured once: a second token presented under the same renewal is refused', async () => {
      const acting = await signIn()
      const other = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()

      const results = await withSessionRenewal(renewal, async () => [
        await sessionEndpoint(acting, { session: {} }),
        await sessionEndpoint(other, { session: {} }),
        await sessionEndpoint(acting, { session: {} }),
      ])

      expect(results.map((result) => result.userId)).toEqual([USER_ID, null, null])
    })

    it('is spent by the first token it sees, even one it does not fit', async () => {
      const acting = await signIn()
      const stranger = await signIn(OTHER_USER_ID)
      users[OTHER_USER_ID].passwordChangedAt = new Date(Date.now() + 1)
      advance(60_000)
      const renewal = endOtherSessions()

      const results = await withSessionRenewal(renewal, async () => [
        await sessionEndpoint(stranger, { session: {} }),
        await sessionEndpoint(acting, { session: {} }),
      ])

      expect(results.map((result) => result.userId)).toEqual([null, null])
    })

    it('is for one user: it does not renew another user’s stale session', async () => {
      const stranger = await signIn(OTHER_USER_ID)
      advance(60_000)
      users[OTHER_USER_ID].passwordChangedAt = new Date()
      const renewal = endOtherSessions(USER_ID)
      // The numbers match the stranger's own row, the user does not
      const forOther: SessionRenewal = {
        ...renewal,
        from: 0,
        to: users[OTHER_USER_ID].passwordChangedAt?.getTime() ?? 0,
      }

      const result = await withSessionRenewal(forOther, () =>
        sessionEndpoint(stranger, { session: {} }),
      )

      expect(result.userId).toBeNull()
    })

    it('does not renew a session that was already invalid before the change', async () => {
      // Signed out by an earlier password change, and never signed in again
      const stale = await signIn()
      advance(60_000)
      users[USER_ID].passwordChangedAt = new Date()
      advance(60_000)

      const renewed = await renewAsActingRequest(stale, endOtherSessions())

      expect(renewed).toMatchObject({ invalidated: true })
      expect((await apiRequest(renewed)).userId).toBeNull()
    })

    it('does not renew a legacy token that cannot show it signed in after the last change', async () => {
      users[USER_ID].passwordChangedAt = new Date(Date.now() - 60_000)
      const { signedInAt: _signedInAt, passwordChangedAt: _claim, ...legacy } = await signIn()
      const cookie = await reissue(legacy)
      advance(60_000)

      const renewed = await renewAsActingRequest(cookie, endOtherSessions())

      expect(renewed).toMatchObject({ invalidated: true })
    })

    it('is void when the password changes after it was granted', async () => {
      const acting = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()
      // A password change in another session commits before the cookie is re-issued
      advance(5)
      users[USER_ID].passwordChangedAt = new Date()

      const renewed = await renewAsActingRequest(acting, renewal)

      expect(renewed).toMatchObject({ invalidated: true })
    })

    it('applies only to the server-side update, not to an ordinary request inside the scope', async () => {
      const acting = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()

      const token = await withSessionRenewal(renewal, () => runJwt({ token: acting }))

      expect(token).toMatchObject({ invalidated: true })
    })
  })

  describe('renewCurrentSession()', () => {
    it('does not fail the request when the cookie cannot be re-issued', async () => {
      // The change is already committed; without a new cookie the acting
      // session is simply signed out like the others
      const acting = await signIn()
      advance(60_000)
      const renewal = endOtherSessions()
      harness.unstableUpdate = async () => {
        throw new Error('`headers` was called outside a request scope')
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

      await expect(renewCurrentSession(renewal)).resolves.toBeUndefined()

      expect(warn).toHaveBeenCalledTimes(1)
      warn.mockRestore()
      expect((await apiRequest(acting)).userId).toBeNull()
    })
  })
})
