/**
 * A username is looked up exactly (ignoring case): `_` and `%` in it are not
 * wildcards (PUNT-465).
 *
 * `{ equals, mode: 'insensitive' }` compiles to ILIKE, where `_` stands for any
 * one character and `%` for any run of them. Underscores are allowed in
 * usernames, so "a_b" also matched "axb": signing in as one could resolve to
 * the other, registering one was refused while the other existed, and an admin
 * acting on one could change or delete the other.
 *
 * Real test database, real handlers and the real authorize() of auth.ts. Only
 * the session is mocked.
 */

import bcrypt from 'bcryptjs'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

type Credentials = { username: string; password: string }
type Authorize = (credentials: Credentials, request: Request) => Promise<{ id: string } | null>
type AuthConfig = { providers: Array<{ authorize: unknown }> }

const nextAuth = vi.hoisted(() => ({ config: null as AuthConfig | null }))

vi.mock('next-auth', () => {
  class CredentialsSignin extends Error {
    code = 'credentials'
  }
  return {
    CredentialsSignin,
    default: (config: AuthConfig) => {
      nextAuth.config = config
      return { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }
    },
  }
})
vi.mock('next-auth/providers/credentials', () => ({ default: (options: unknown) => options }))

const session = vi.hoisted(() => ({
  user: { id: '', username: '', isSystemAdmin: true, isActive: true },
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(async () => session.user),
  requireSystemAdmin: vi.fn(async () => session.user),
  getCurrentUser: vi.fn(async () => session.user),
  getSessionBinding: vi.fn(async () => null),
}))

import { DELETE as RESET_2FA } from '@/app/api/admin/users/[username]/2fa/route'
import { GET as AVAILABLE_PROJECTS } from '@/app/api/admin/users/[username]/available-projects/route'
import { DELETE as RESET_RATE_LIMITS } from '@/app/api/admin/users/[username]/rate-limits/route'
import {
  DELETE as ADMIN_DELETE,
  GET as ADMIN_GET,
  PATCH as ADMIN_PATCH,
} from '@/app/api/admin/users/[username]/route'
import { POST as ADMIN_CREATE } from '@/app/api/admin/users/route'
import { POST as CODE_PRE_CHECK } from '@/app/api/auth/2fa/verify/route'
import { POST as PASSWORD_PRE_CHECK } from '@/app/api/auth/check-2fa/route'
import { POST as REGISTER } from '@/app/api/auth/register/route'
import { GET as USER_PROFILE } from '@/app/api/users/[username]/route'
import '@/lib/auth'
import { db } from '@/lib/db'

/** Every user these tests create has a username starting with this */
const PREFIX = 'wild465-'
const ADMIN = `${PREFIX}admin`
/** The account that exists */
const AXB = `${PREFIX}axb`
/** A different username that matches it when `_` is read as a wildcard */
const A_B = `${PREFIX}a_b`
/** And one that matches it (and the admin) when `%` is */
const PERCENT = `${PREFIX}a%`
const PASSWORD = 'Wildcard-Password-465'
const NEW_PASSWORD = 'Another-Password-465'

// Each test makes a few dozen round trips to a database that other test runs may share
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

function request(method: string, body?: unknown) {
  return new Request('http://localhost:3000/api/x', {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'wildcard-test' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

const params = (username: string) => ({ params: Promise.resolve({ username }) })

async function read(response: Response) {
  return { status: response.status, body: await response.json() }
}

function authorize(username: string) {
  const provider = nextAuth.config?.providers[0]
  if (!provider) throw new Error('auth.ts did not register a credentials provider')
  return (provider.authorize as Authorize)({ username, password: PASSWORD }, request('POST'))
}

const axb = () => db.user.findUniqueOrThrow({ where: { id: AXB } })

async function cleanup() {
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: 'fingerprint:' } } })
  await db.user.deleteMany({ where: { username: { startsWith: PREFIX } } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { username: { startsWith: PREFIX } } })
}

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  const passwordHash = await bcrypt.hash(PASSWORD, 4)
  await db.user.createMany({
    data: [
      { id: ADMIN, username: ADMIN, name: 'Admin', passwordHash, isSystemAdmin: true },
      // A second admin, so that deleting or demoting one is never refused as the last
      { id: `${PREFIX}admin2`, username: `${PREFIX}admin2`, name: 'Admin 2', isSystemAdmin: true },
      {
        id: AXB,
        username: AXB,
        name: 'Axb',
        passwordHash,
        email: `${PREFIX}axb@example.com`,
        totpEnabled: true,
        totpSecret: 'not-a-real-secret',
      },
    ],
  })
  session.user = { id: ADMIN, username: ADMIN, isSystemAdmin: true, isActive: true }
})

afterAll(cleanup)

describe.each([
  ['an underscore', A_B],
  ['a percent sign', PERCENT],
])('a username with %s is not a pattern', (_what, lookalike) => {
  describe('signing in', () => {
    it('does not sign in as the account the pattern would match', async () => {
      await expect(authorize(lookalike)).resolves.toBeNull()
      // The right username is still found, in any case: its password is
      // accepted and the second factor asked for
      await expect(authorize(AXB.toUpperCase())).rejects.toThrow('2FA_REQUIRED')
    })

    it('does not pass the password pre-check of the login form', async () => {
      const result = await read(
        await PASSWORD_PRE_CHECK(request('POST', { username: lookalike, password: PASSWORD })),
      )
      expect(result).toEqual({ status: 401, body: { error: 'Invalid credentials' } })
    })

    it('does not pass the code pre-check of the login form', async () => {
      const result = await read(
        await CODE_PRE_CHECK(
          request('POST', { username: lookalike, password: PASSWORD, code: '123456' }),
        ),
      )
      // With the pattern matched, the password was accepted and the code judged
      expect(result).toEqual({ status: 401, body: { error: 'Invalid credentials' } })
    })

    it('does not count a failed attempt against the other account', async () => {
      await PASSWORD_PRE_CHECK(request('POST', { username: lookalike, password: 'wrong' }))
      expect(await db.rateLimit.count({ where: { identifier: AXB, endpoint: 'auth/login' } })).toBe(
        0,
      )
    })
  })

  describe('admin routes', () => {
    it('GET answers 404', async () => {
      const result = await read(await ADMIN_GET(request('GET'), params(lookalike)))
      expect(result.status).toBe(404)
    })

    it('PATCH answers 404 and changes nobody', async () => {
      const result = await read(
        await ADMIN_PATCH(request('PATCH', { name: 'Renamed' }), params(lookalike)),
      )
      expect(result.status).toBe(404)
      expect((await axb()).name).toBe('Axb')
    })

    it('DELETE answers 404 and deletes nobody', async () => {
      const result = await read(
        await ADMIN_DELETE(
          new Request('http://localhost:3000/api/x?permanent=true', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmPassword: PASSWORD }),
          }),
          params(lookalike),
        ),
      )
      expect(result.status).toBe(404)
      expect(await db.user.count({ where: { id: AXB } })).toBe(1)
    })

    it('2FA reset answers 404 and resets nobody', async () => {
      const result = await read(
        await RESET_2FA(request('DELETE', { password: PASSWORD }), params(lookalike)),
      )
      expect(result.status).toBe(404)
      expect((await axb()).totpEnabled).toBe(true)
    })

    it('rate-limit reset answers 404', async () => {
      const result = await read(await RESET_RATE_LIMITS(request('DELETE'), params(lookalike)))
      expect(result.status).toBe(404)
    })

    it('available projects answers 404', async () => {
      const result = await read(await AVAILABLE_PROJECTS(request('GET'), params(lookalike)))
      expect(result.status).toBe(404)
    })
  })

  it('GET /api/users/[username] answers 404', async () => {
    const result = await read(await USER_PROFILE(request('GET'), params(lookalike)))
    expect(result.status).toBe(404)
  })
})

describe('"a_b" and "axb" are two usernames', () => {
  it('registering one is not refused because the other exists', async () => {
    const result = await read(
      await REGISTER(request('POST', { username: A_B, name: 'A B', password: NEW_PASSWORD })),
    )
    expect(result.status).toBe(200)
    expect(result.body.user.username).toBe(A_B)
    // The same username in another case is still taken
    const again = await read(
      await REGISTER(
        request('POST', { username: A_B.toUpperCase(), name: 'A B', password: NEW_PASSWORD }),
      ),
    )
    expect(again).toEqual({ status: 400, body: { error: 'This username is already taken' } })
  })

  it('an admin can create one while the other exists', async () => {
    const result = await read(
      await ADMIN_CREATE(
        request('POST', {
          username: A_B,
          name: 'A B',
          password: NEW_PASSWORD,
          confirmPassword: PASSWORD,
        }),
      ),
    )
    expect(result.status).toBe(201)
    expect(await db.user.count({ where: { username: A_B } })).toBe(1)
  })

  it('each signs in as themselves once both exist', async () => {
    await db.user.create({
      data: {
        id: A_B,
        username: A_B,
        name: 'A B',
        passwordHash: await bcrypt.hash(PASSWORD, 4),
      },
    })
    await db.user.update({ where: { id: AXB }, data: { totpEnabled: false, totpSecret: null } })

    await expect(authorize(A_B)).resolves.toMatchObject({ id: A_B })
    await expect(authorize(AXB)).resolves.toMatchObject({ id: AXB })
    await expect(authorize(A_B.toUpperCase())).resolves.toMatchObject({ id: A_B })
  })

  it('resetting the rate limits of one leaves the other’s alone', async () => {
    await db.user.create({ data: { id: A_B, username: A_B, name: 'A B' } })
    await db.rateLimit.createMany({
      data: [
        { identifier: A_B, endpoint: 'auth/login', count: 3, windowStart: new Date() },
        { identifier: AXB, endpoint: 'auth/login', count: 3, windowStart: new Date() },
      ],
    })

    const result = await read(await RESET_RATE_LIMITS(request('DELETE'), params(A_B)))

    expect(result.status).toBe(200)
    expect(await db.rateLimit.count({ where: { identifier: A_B } })).toBe(0)
    expect(await db.rateLimit.count({ where: { identifier: AXB } })).toBe(1)
  })
})

describe('the email pre-checks of the admin routes ignore case', () => {
  it('creating a user with an address that exists in another case is refused before the insert', async () => {
    const create = vi.spyOn(db.user, 'create')
    const result = await read(
      await ADMIN_CREATE(
        request('POST', {
          username: `${PREFIX}new`,
          name: 'New',
          email: `${PREFIX}AXB@Example.com`,
          password: NEW_PASSWORD,
          confirmPassword: PASSWORD,
        }),
      ),
    )
    expect(result).toEqual({ status: 400, body: { error: 'Email already exists' } })
    expect(create).not.toHaveBeenCalled()
    create.mockRestore()
  })

  it('changing a user’s address to one that exists in another case is refused before the update', async () => {
    const update = vi.spyOn(db.user, 'update')
    const result = await read(
      await ADMIN_PATCH(
        request('PATCH', { email: `${PREFIX}AXB@Example.com`, confirmPassword: PASSWORD }),
        params(`${PREFIX}admin2`),
      ),
    )
    expect(result).toEqual({ status: 400, body: { error: 'Email already in use' } })
    expect(update).not.toHaveBeenCalled()
    update.mockRestore()
  })

  it('an address with an underscore is not a pattern either', async () => {
    await db.user.update({
      where: { id: AXB },
      data: { email: `${PREFIX}cxd@example.com` },
    })
    const result = await read(
      await ADMIN_PATCH(
        request('PATCH', { email: `${PREFIX}c_d@example.com`, confirmPassword: PASSWORD }),
        params(`${PREFIX}admin2`),
      ),
    )
    expect(result.status).toBe(200)
    expect(result.body.email).toBe(`${PREFIX}c_d@example.com`)
  })
})
