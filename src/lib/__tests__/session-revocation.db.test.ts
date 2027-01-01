/**
 * Signing out ends the session on the server, not only in the browser that
 * signed out (real database; the callbacks of auth.ts are called the way
 * Auth.js calls them).
 *
 * A session is a signed cookie, and a copy of it made before the sign-out
 * would otherwise stay valid until it expires. Signing out records the
 * session as revoked; the jwt callback, which every authenticated request and
 * every re-issue of the cookie goes through, rejects a revoked session.
 */

import type { NextAuthConfig } from 'next-auth'
import type { JWT } from 'next-auth/jwt'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const captured = vi.hoisted(() => ({ config: undefined as unknown }))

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

import '@/lib/auth'
import { db } from '@/lib/db'
import { cleanupExpiredRateLimits } from '@/lib/rate-limit'
import { REVOKED_SESSION_ENDPOINT, SESSION_MAX_AGE_SECONDS } from '@/lib/session-revocation'
import { loadSessionUser } from '@/lib/session-user'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const USER = 'session-revocation-user'
const OTHER = 'session-revocation-other'

const config = () => captured.config as NextAuthConfig

async function jwt(params: { token: JWT; user?: { id: string; passwordChangedAt: number } }) {
  const callback = config().callbacks?.jwt as unknown as (p: typeof params) => Promise<JWT>
  return callback({ ...params, token: { ...params.token } })
}

/** A sign-in: the token that becomes the session cookie. */
async function signIn(userId = USER): Promise<JWT> {
  // Two sign-ins of one user are told apart by when they happened
  await new Promise((resolve) => setTimeout(resolve, 5))
  return jwt({ token: {}, user: { id: userId, passwordChangedAt: 0 } })
}

/** What Auth.js does on POST /api/auth/signout: the event gets the decoded cookie. */
async function signOut(token: JWT | null) {
  await config().events?.signOut?.({ token } as never)
}

/** Whether a request carrying this cookie is authenticated. */
async function accepted(token: JWT): Promise<boolean> {
  const result = await jwt({ token })
  return !result.invalidated && result.id === token.id
}

const revocations = () =>
  db.rateLimit.findMany({
    where: { endpoint: REVOKED_SESSION_ENDPOINT, identifier: { contains: 'session-revocation-' } },
  })

async function cleanup() {
  await db.rateLimit.deleteMany({
    where: { endpoint: REVOKED_SESSION_ENDPOINT, identifier: { contains: 'session-revocation-' } },
  })
  await db.user.deleteMany({ where: { id: { in: [USER, OTHER] } } })
}

beforeAll(cleanup)
beforeEach(async () => {
  await cleanup()
  await db.user.createMany({
    data: [USER, OTHER].map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
})
afterAll(cleanup)

describe('a session that signed out', () => {
  it('is refused afterwards, a copy of its cookie included', async () => {
    const session = await signIn()
    const copy = { ...session }
    expect(await accepted(copy)).toBe(true)

    await signOut(session)

    expect(await accepted(copy)).toBe(false)
    // And stays refused: the rejected token is never looked up again
    expect((await jwt({ token: copy })).invalidated).toBe(true)
  })

  it('leaves the other sessions of the user, and other users, signed in', async () => {
    const laptop = await signIn()
    const phone = await signIn()
    const somebodyElse = await signIn(OTHER)

    await signOut(laptop)

    expect(await accepted(laptop)).toBe(false)
    expect(await accepted(phone)).toBe(true)
    expect(await accepted(somebodyElse)).toBe(true)
  })

  it('is recorded until every copy of the cookie has expired, then forgotten', async () => {
    const session = await signIn()
    const before = Date.now()
    await signOut(session)

    const [record] = await revocations()
    const expires = record.windowStart.getTime()
    expect(expires).toBeGreaterThanOrEqual(before + SESSION_MAX_AGE_SECONDS * 1000)
    expect(expires).toBeLessThanOrEqual(Date.now() + SESSION_MAX_AGE_SECONDS * 1000)
    // The cookie lives exactly as long as Auth.js is told
    expect(config().session?.maxAge).toBe(SESSION_MAX_AGE_SECONDS)

    // The sweep of the table keeps it while a copy could still decode...
    await cleanupExpiredRateLimits()
    expect(await revocations()).toHaveLength(1)

    // ...and removes it after
    await db.rateLimit.update({
      where: { id: record.id },
      data: { windowStart: new Date(Date.now() - 1000) },
    })
    await cleanupExpiredRateLimits()
    expect(await revocations()).toHaveLength(0)
  })

  it('signing out twice, or with a cookie that names no session, is not an error', async () => {
    const session = await signIn()
    await signOut(session)
    await signOut(session)
    await signOut(null)
    await signOut({ id: USER })
    await signOut({})

    expect(await revocations()).toHaveLength(1)
  })
})

describe('the read the jwt callback makes', () => {
  it('returns the user as Prisma does, with whether the session is revoked', async () => {
    const changed = new Date('2026-12-30T12:34:56.789Z')
    await db.user.update({ where: { id: USER }, data: { passwordChangedAt: changed } })

    const found = await loadSessionUser(USER, 1_800_000_000_000)

    expect(found.revoked).toBe(false)
    expect(found.user).toEqual(
      await db.user.findUnique({
        where: { id: USER },
        select: {
          id: true,
          username: true,
          email: true,
          name: true,
          avatar: true,
          avatarColor: true,
          isSystemAdmin: true,
          isActive: true,
          passwordChangedAt: true,
        },
      }),
    )
    expect(found.user?.passwordChangedAt?.getTime()).toBe(changed.getTime())
  })

  it('finds no user for an unknown id', async () => {
    expect(await loadSessionUser('session-revocation-nobody', 1)).toEqual({
      user: null,
      revoked: false,
    })
  })
})
