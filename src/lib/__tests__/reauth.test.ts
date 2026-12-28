/**
 * Unit tests for the re-auth grant itself (reauth.ts): how it is signed and
 * read, how long it lives, and how the session it is bound to is identified.
 * What the routes do with it is in src/app/api/__tests__/reauth-grant.db.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const demo = vi.hoisted(() => ({ enabled: false }))

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/db', () => ({
  db: { user: { findUnique: vi.fn() }, rateLimit: { updateMany: vi.fn() }, $queryRaw: vi.fn() },
}))
vi.mock('@/lib/demo/demo-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/demo/demo-config')>()),
  isDemoMode: () => demo.enabled,
}))
vi.mock('@/lib/demo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/demo')>()),
  isDemoMode: () => demo.enabled,
}))

import { auth } from '@/lib/auth'
import { getSessionBinding } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import {
  decodeReauthGrant,
  encodeReauthGrant,
  expiredReauthGrantCookies,
  parseGrantTtlSeconds,
  REAUTH_GRANT_TTL_MS,
  type ReauthGrantClaims,
  reauthGrantCookieName,
  requireReauth,
} from '../reauth'

const mockAuth = vi.mocked(auth) as unknown as ReturnType<typeof vi.fn>

const CLAIMS: ReauthGrantClaims = {
  uid: 'user-1',
  sid: '1798452000000',
  purpose: 'admin-users',
  pca: 0,
  iat: 1_798_452_000_000,
  exp: 1_798_452_300_000,
}

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'unit-test-secret')
  demo.enabled = false
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('grant lifetime', () => {
  it('is five minutes unless configured', () => {
    expect(parseGrantTtlSeconds(undefined)).toBe(300)
    expect(parseGrantTtlSeconds('')).toBe(300)
    expect(REAUTH_GRANT_TTL_MS).toBe(300_000)
  })

  it('takes a whole number of seconds from REAUTH_GRANT_TTL_SECONDS', () => {
    expect(parseGrantTtlSeconds('20')).toBe(20)
    expect(parseGrantTtlSeconds('600')).toBe(600)
  })

  it.each(['0', '-5', '1.5', 'abc', 'Infinity', 'NaN'])(
    'falls back to the default for "%s"',
    (value) => {
      expect(parseGrantTtlSeconds(value)).toBe(300)
    },
  )

  it('is capped at fifteen minutes, so a typo cannot make grants permanent', () => {
    expect(parseGrantTtlSeconds('900')).toBe(900)
    expect(parseGrantTtlSeconds('901')).toBe(900)
    expect(parseGrantTtlSeconds('31536000')).toBe(900)
  })
})

describe('encoding', () => {
  it('reads back what it signed', () => {
    expect(decodeReauthGrant(encodeReauthGrant(CLAIMS))).toEqual(CLAIMS)
  })

  it('does not put the secret, or anything but the claims, in the token', () => {
    const [version, payload, signature] = encodeReauthGrant(CLAIMS).split('.')

    expect(version).toBe('v1')
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual(CLAIMS)
    expect(Buffer.from(signature, 'base64url')).toHaveLength(32)
  })

  it('rejects a token signed with another secret', () => {
    const token = encodeReauthGrant(CLAIMS)
    vi.stubEnv('AUTH_SECRET', 'another-secret')

    expect(decodeReauthGrant(token)).toBeNull()
  })

  it('rejects a token whose claims were changed', () => {
    const [version, , signature] = encodeReauthGrant(CLAIMS).split('.')
    const changed = Buffer.from(JSON.stringify({ ...CLAIMS, uid: 'user-2' })).toString('base64url')

    expect(decodeReauthGrant(`${version}.${changed}.${signature}`)).toBeNull()
  })

  it.each(['', 'v1', 'v1.e30', 'v1.e30.', 'v1.e30.AAAA', 'a.b.c.d', 'not a token'])(
    'rejects "%s"',
    (token) => {
      expect(decodeReauthGrant(token)).toBeNull()
    },
  )

  it.each([
    ['a missing claim', { uid: undefined }],
    ['a claim of the wrong type', { exp: '1798452300000' }],
    ['an unknown purpose', { purpose: 'everything' }],
  ])('rejects a correctly signed token with %s', (_name, change) => {
    const token = encodeReauthGrant({ ...CLAIMS, ...change } as unknown as ReauthGrantClaims)

    expect(decodeReauthGrant(token)).toBeNull()
  })

  it('rejects a correctly signed token that is not an object', () => {
    expect(decodeReauthGrant(encodeReauthGrant(null as unknown as ReauthGrantClaims))).toBeNull()
  })

  it('cannot issue or accept anything without AUTH_SECRET', () => {
    const token = encodeReauthGrant(CLAIMS)
    vi.stubEnv('AUTH_SECRET', '')

    expect(() => encodeReauthGrant(CLAIMS)).toThrow(/AUTH_SECRET/)
    expect(decodeReauthGrant(token)).toBeNull()
  })
})

describe('cookies', () => {
  it('names the cookie after the purpose', () => {
    expect(reauthGrantCookieName('admin-users')).toBe('punt.reauth.admin-users')
  })

  it('removes every grant cookie at sign-out', () => {
    expect(expiredReauthGrantCookies()).toEqual([
      'punt.reauth.admin-users=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict',
      'punt.reauth.2fa-setup=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict',
    ])
  })
})

describe('getSessionBinding', () => {
  it('identifies the session by its user and the moment it signed in', async () => {
    mockAuth.mockResolvedValue({ user: { id: 'user-1' }, signedInAt: 1_798_452_000_000 })

    expect(await getSessionBinding()).toEqual({ userId: 'user-1', sessionId: '1798452000000' })
  })

  it('tells two sessions of one user apart', async () => {
    mockAuth.mockResolvedValueOnce({ user: { id: 'user-1' }, signedInAt: 1_798_452_000_000 })
    const first = await getSessionBinding()
    mockAuth.mockResolvedValueOnce({ user: { id: 'user-1' }, signedInAt: 1_798_452_000_001 })
    const second = await getSessionBinding()

    expect(first?.sessionId).not.toBe(second?.sessionId)
  })

  it.each([
    ['there is no session', null],
    ['the session was rejected', { user: null, signedInAt: 1_798_452_000_000 }],
    ['the session predates the sign-in claim', { user: { id: 'user-1' } }],
  ])('is null when %s', async (_name, session) => {
    mockAuth.mockResolvedValue(session)

    expect(await getSessionBinding()).toBeNull()
  })

  it('is null in demo mode, without asking for a session', async () => {
    demo.enabled = true

    expect(await getSessionBinding()).toBeNull()
    expect(mockAuth).not.toHaveBeenCalled()
  })
})

describe('requireReauth in demo mode', () => {
  it('asks for nothing and touches nothing: demo mode has no passwords', async () => {
    demo.enabled = true

    const denied = await requireReauth(new Request('http://localhost/api'), { id: 'demo' }, {})

    expect(denied).toBeNull()
    expect(db.user.findUnique).not.toHaveBeenCalled()
    expect(db.$queryRaw).not.toHaveBeenCalled()
  })
})
