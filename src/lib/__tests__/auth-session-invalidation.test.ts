/**
 * Session invalidation tests for the jwt/session callbacks in auth.ts (PUNT-445).
 *
 * The callbacks are exercised the way requests exercise them:
 *
 * - Every request passes through the proxy (src/proxy.ts), which has no jwt
 *   callback of its own. It decodes the session cookie and re-encodes it
 *   unchanged, which stamps a fresh `iat`, and sends that cookie back on the
 *   response. `reissue()` does this with the real Auth.js encode/decode.
 * - A route handler then calls `auth()`, which runs the jwt and session
 *   callbacks from auth.ts against the cookie the request carried. Their
 *   result decides whether the request is authenticated, but is NOT written
 *   back to the cookie (`apiRequest()`).
 * - Only `/api/auth/session` (and sign-in) persist what the jwt callback
 *   returns (`sessionEndpointRequest()`).
 */

import type { NextAuthConfig, Session } from 'next-auth'
import { decode, encode, type JWT } from 'next-auth/jwt'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Callbacks = NonNullable<NextAuthConfig['callbacks']>

const captured = vi.hoisted(() => ({ config: undefined as unknown }))

// Capture the config auth.ts passes to NextAuth() so its callbacks can be called directly
vi.mock('next-auth', () => {
  class CredentialsSignin extends Error {
    code = 'credentials'
  }
  return {
    CredentialsSignin,
    default: (config: unknown) => {
      captured.config = config
      return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }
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
  db: {
    user: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
    },
  },
}))

import '@/lib/auth'
import { db } from '@/lib/db'

const mockFindUnique = vi.mocked(db.user.findUnique) as unknown as ReturnType<typeof vi.fn>

const SECRET = 'test-secret-for-session-invalidation'
const SALT = 'authjs.session-token'
const USER_ID = 'user-1'
const SIGN_IN_TIME = new Date('2026-12-27T10:00:00.000Z')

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

/** The user row the jwt callback reads; tests mutate it to simulate changes. */
let dbUser: DbUser | null

function callbacks(): Required<Pick<Callbacks, 'jwt' | 'session'>> {
  const config = captured.config as NextAuthConfig
  if (!config.callbacks?.jwt || !config.callbacks.session) {
    throw new Error('auth.ts did not register jwt/session callbacks')
  }
  return { jwt: config.callbacks.jwt, session: config.callbacks.session }
}

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms)
}

/** Encode and decode a token as Auth.js does when it re-issues the session cookie. */
async function reissue(token: JWT): Promise<JWT> {
  const cookie = await encode({ token, secret: SECRET, salt: SALT })
  const decoded = await decode({ token: cookie, secret: SECRET, salt: SALT })
  if (!decoded) throw new Error('cookie did not decode')
  return decoded
}

async function runJwt(cookie: JWT): Promise<JWT | null> {
  const jwt = callbacks().jwt as unknown as (params: { token: JWT }) => Promise<JWT | null>
  return jwt({ token: { ...cookie } })
}

/** The user id the session callback exposes for a token, or null when unauthenticated. */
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

/** Sign in: the jwt callback runs with `user`, and the result becomes the cookie. */
async function signIn(): Promise<JWT> {
  const jwt = callbacks().jwt as unknown as (params: {
    token: JWT
    user: { id: string; name: string; email: string | null }
    trigger: 'signIn'
  }) => Promise<JWT | null>
  const token = await jwt({
    token: { name: 'Test User', email: null, sub: USER_ID },
    user: { id: USER_ID, name: 'Test User', email: null },
    trigger: 'signIn',
  })
  if (!token) throw new Error('sign-in did not produce a token')
  return reissue(token)
}

/**
 * Any request to a normal API route: auth() decides from the request's cookie,
 * and the response carries the proxy's unchanged re-issue of that cookie.
 */
async function apiRequest(cookie: JWT): Promise<{ userId: string | null; cookie: JWT }> {
  const userId = await sessionUserId(await runJwt(cookie))
  return { userId, cookie: await reissue(cookie) }
}

/** GET /api/auth/session: the only request that persists the jwt callback's result. */
async function sessionEndpointRequest(
  cookie: JWT,
): Promise<{ userId: string | null; cookie: JWT | null }> {
  const token = await runJwt(cookie)
  return {
    userId: await sessionUserId(token),
    cookie: token === null ? null : await reissue(token),
  }
}

function changePassword() {
  if (!dbUser) throw new Error('no user')
  dbUser.passwordChangedAt = new Date()
}

describe('session invalidation (PUNT-445)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(SIGN_IN_TIME)
    mockFindUnique.mockReset()
    dbUser = {
      id: USER_ID,
      username: 'testuser',
      email: null,
      name: 'Test User',
      avatar: null,
      avatarColor: null,
      isSystemAdmin: false,
      isActive: true,
      passwordChangedAt: null,
    }
    mockFindUnique.mockImplementation(async () => (dbUser ? { ...dbUser } : null))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('after a password change (or admin password / 2FA reset)', () => {
    it('keeps rejecting an older session although its cookie is re-issued with a later iat', async () => {
      let cookie = await signIn()
      expect((await apiRequest(cookie)).userId).toBe(USER_ID)

      advance(2000)
      changePassword()
      const changedAtSeconds = Math.floor(Date.now() / 1000)

      // Request 1: rejected. Its response re-issues the cookie.
      advance(1500)
      const first = await apiRequest(cookie)
      expect(first.userId).toBeNull()
      cookie = first.cookie

      // The re-issued cookie now looks newer than the password change...
      expect(cookie.iat).toBeGreaterThan(changedAtSeconds)

      // ...and must still be rejected, on request 2 and every request after it.
      for (let request = 2; request <= 7; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })

    it('rejects a session that signed in less than a second before the change', async () => {
      const cookie = await signIn()

      advance(300)
      changePassword()

      advance(100)
      expect((await apiRequest(cookie)).userId).toBeNull()
    })

    it('keeps a session that signed in after the change', async () => {
      const stale = await signIn()

      advance(2000)
      changePassword()

      advance(1000)
      let fresh = await signIn()
      for (let request = 1; request <= 6; request++) {
        advance(1000)
        const next = await apiRequest(fresh)
        expect(next.userId, `request ${request}`).toBe(USER_ID)
        fresh = next.cookie
      }

      // The fresh sign-in does not revive the older session
      expect((await apiRequest(stale)).userId).toBeNull()
    })

    it('does not repopulate an invalidated cookie written by the session endpoint', async () => {
      let cookie = await signIn()

      advance(2000)
      changePassword()

      advance(1000)
      const invalidated = await sessionEndpointRequest(cookie)
      expect(invalidated.userId).toBeNull()
      expect(invalidated.cookie).toMatchObject({ invalidated: true })
      expect(invalidated.cookie).not.toHaveProperty('id')
      cookie = invalidated.cookie as JWT

      mockFindUnique.mockClear()
      for (let request = 1; request <= 3; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
      const again = await sessionEndpointRequest(cookie)
      expect(again.userId).toBeNull()
      expect(again.cookie).toMatchObject({ invalidated: true })
    })
  })

  describe('signedInAt claim', () => {
    it('is set at sign-in and survives the cookie being re-issued, unlike iat', async () => {
      let cookie = await signIn()
      const signedInAt = cookie.signedInAt
      const firstIat = cookie.iat
      expect(signedInAt).toBe(SIGN_IN_TIME.getTime())

      for (let request = 1; request <= 3; request++) {
        advance(5000)
        const next = await apiRequest(cookie)
        expect(next.userId).toBe(USER_ID)
        cookie = next.cookie
      }
      advance(5000)
      const refreshed = await sessionEndpointRequest(cookie)
      expect(refreshed.userId).toBe(USER_ID)

      expect(refreshed.cookie?.signedInAt).toBe(signedInAt)
      expect(refreshed.cookie?.iat).toBeGreaterThan(firstIat as number)
    })
  })

  describe('tokens issued before the signedInAt claim existed', () => {
    /** A cookie from before this fix: same claims, no signedInAt. */
    async function legacyCookie(): Promise<JWT> {
      const { signedInAt: _signedInAt, ...claims } = await signIn()
      return reissue(claims)
    }

    it('stay valid while the user has never had a password change', async () => {
      let cookie = await legacyCookie()
      expect(cookie).not.toHaveProperty('signedInAt')

      for (let request = 1; request <= 3; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBe(USER_ID)
        cookie = next.cookie
      }
    })

    it('are rejected for good once the password changes', async () => {
      let cookie = await legacyCookie()

      advance(2000)
      changePassword()

      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })

    it('are rejected when the password changed earlier, because a rolling iat proves nothing', async () => {
      const cookie = await legacyCookie()
      // A change that predates the cookie's (re-issued) iat: before the fix this
      // is exactly what a session that outlived a password change looked like.
      if (!dbUser) throw new Error('no user')
      dbUser.passwordChangedAt = new Date(Date.now() - 60_000)

      advance(1000)
      expect((await apiRequest(cookie)).userId).toBeNull()
    })
  })

  describe('the passwordChangedAt a sign-in was verified against (PUNT-452)', () => {
    /**
     * Sign in the way authorize() reports it since PUNT-452: the user carries
     * the passwordChangedAt of the row whose password hash was checked (0 for
     * "never changed"). `signIn()` above, without it, is a token from before.
     */
    async function signInVerifiedAgainst(passwordChangedAt: Date | null): Promise<JWT> {
      const jwt = callbacks().jwt as unknown as (params: {
        token: JWT
        user: { id: string; name: string; email: string | null; passwordChangedAt: number }
        trigger: 'signIn'
      }) => Promise<JWT | null>
      const token = await jwt({
        token: { name: 'Test User', email: null, sub: USER_ID },
        user: {
          id: USER_ID,
          name: 'Test User',
          email: null,
          passwordChangedAt: passwordChangedAt?.getTime() ?? 0,
        },
        trigger: 'signIn',
      })
      if (!token) throw new Error('sign-in did not produce a token')
      return reissue(token)
    }

    function currentPasswordChangedAt() {
      if (!dbUser) throw new Error('no user')
      return dbUser.passwordChangedAt
    }

    it('rejects a sign-in that a password change overtook, although it is stamped later than the change', async () => {
      // authorize() checked the old password...
      const verifiedAgainst = currentPasswordChangedAt()
      // ...the change committed...
      advance(5)
      changePassword()
      // ...and then the session was built.
      advance(5)
      let cookie = await signInVerifiedAgainst(verifiedAgainst)

      expect(cookie.signedInAt).toBeGreaterThan(currentPasswordChangedAt()?.getTime() as number)
      expect(cookie).toMatchObject({ invalidated: true })
      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })

    it('rejects an overtaken sign-in for a user who had changed their password before', async () => {
      changePassword()
      advance(60_000)
      const verifiedAgainst = currentPasswordChangedAt()
      advance(5)
      changePassword()
      advance(5)

      const cookie = await signInVerifiedAgainst(verifiedAgainst)

      expect((await apiRequest(cookie)).userId).toBeNull()
    })

    it('keeps a session that was verified against the current password', async () => {
      let neverChanged = await signInVerifiedAgainst(currentPasswordChangedAt())
      for (let request = 1; request <= 3; request++) {
        advance(1000)
        const next = await apiRequest(neverChanged)
        expect(next.userId, `request ${request}`).toBe(USER_ID)
        neverChanged = next.cookie
      }

      changePassword()
      advance(1000)
      let afterChange = await signInVerifiedAgainst(currentPasswordChangedAt())
      for (let request = 1; request <= 3; request++) {
        advance(1000)
        const next = await apiRequest(afterChange)
        expect(next.userId, `request ${request}`).toBe(USER_ID)
        afterChange = next.cookie
      }
      // The older session went with the change
      expect((await apiRequest(neverChanged)).userId).toBeNull()
    })

    it('rejects the session for good once the password changes', async () => {
      let cookie = await signInVerifiedAgainst(currentPasswordChangedAt())

      advance(2000)
      changePassword()

      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })

    it('carries the claim through re-issued cookies and the session endpoint', async () => {
      changePassword()
      const changedAt = currentPasswordChangedAt()?.getTime()
      advance(1000)
      let cookie = await signInVerifiedAgainst(currentPasswordChangedAt())
      expect(cookie.passwordChangedAt).toBe(changedAt)

      advance(5000)
      cookie = (await apiRequest(cookie)).cookie
      advance(5000)
      const refreshed = await sessionEndpointRequest(cookie)

      expect(refreshed.userId).toBe(USER_ID)
      expect(refreshed.cookie?.passwordChangedAt).toBe(changedAt)
    })
  })

  describe('disabled and deleted users', () => {
    it('rejects a disabled user on every request', async () => {
      let cookie = await signIn()
      if (!dbUser) throw new Error('no user')
      dbUser.isActive = false

      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })

    it('rejects a deleted user on every request', async () => {
      let cookie = await signIn()
      dbUser = null

      for (let request = 1; request <= 4; request++) {
        advance(1000)
        const next = await apiRequest(cookie)
        expect(next.userId, `request ${request}`).toBeNull()
        cookie = next.cookie
      }
    })
  })

  it('keeps an untouched session valid and exposes the user on the session', async () => {
    let cookie = await signIn()

    for (let request = 1; request <= 3; request++) {
      advance(60_000)
      const next = await apiRequest(cookie)
      expect(next.userId, `request ${request}`).toBe(USER_ID)
      cookie = next.cookie
    }

    const token = await runJwt(cookie)
    expect(token).toMatchObject({ id: USER_ID, username: 'testuser', isSystemAdmin: false })
  })
})

describe('the session says when it signed in (PUNT-456)', () => {
  type SessionCallback = (params: {
    session: { user: { name?: string | null; email?: string | null }; expires: string }
    token: JWT
  }) => Promise<Session | null>

  async function sessionFor(token: JWT) {
    const session = callbacks().session as unknown as SessionCallback
    return session({
      session: { user: { name: 'Test User', email: null }, expires: '2027-01-27T10:00:00.000Z' },
      token,
    })
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(SIGN_IN_TIME)
    mockFindUnique.mockReset()
    mockFindUnique.mockImplementation(async () => ({
      id: USER_ID,
      username: 'testuser',
      email: null,
      name: 'Test User',
      avatar: null,
      avatarColor: null,
      isSystemAdmin: false,
      isActive: true,
      passwordChangedAt: null,
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('exposes the sign-in time, which re-issuing the cookie never moves', async () => {
    let cookie = await signIn()
    advance(60_000)
    cookie = (await apiRequest(cookie)).cookie
    advance(60_000)

    const session = await sessionFor((await runJwt(cookie)) as JWT)

    expect(session?.signedInAt).toBe(SIGN_IN_TIME.getTime())
  })

  it('gives two sign-ins of one user different values', async () => {
    const first = await sessionFor((await runJwt(await signIn())) as JWT)
    advance(1)
    const second = await sessionFor((await runJwt(await signIn())) as JWT)

    expect(first?.signedInAt).not.toBe(second?.signedInAt)
  })

  it('exposes nothing for a session from before the claim existed', async () => {
    const legacy = await reissue({ name: 'Test User', email: null, sub: USER_ID, id: USER_ID })

    const session = await sessionFor((await runJwt(legacy)) as JWT)

    expect(session?.user?.id).toBe(USER_ID)
    expect(session && 'signedInAt' in session).toBe(false)
  })
})
