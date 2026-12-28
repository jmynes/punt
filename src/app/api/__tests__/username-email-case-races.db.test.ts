/**
 * Usernames and email addresses are unique regardless of case. The routes
 * check that before they insert, but two concurrent requests ("Bob" and "bob")
 * both pass the check: only the database can refuse the second one, through
 * the unique indexes on lower(username) and lower(email) that
 * `ensureCustomIndexes` creates (`pnpm db:push`; the test setup runs it too).
 *
 * Real test database and real handlers; the session and the rate limiter are
 * mocked.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ACTOR_ID = 'case-race-actor'
const USER_A = 'case-race-user-a'
const USER_B = 'case-race-user-b'
const PASSWORD = 'Case-Race-Password-1'
const NEW_PASSWORD = 'Another-Strong-Pass-9'
/** Every user these tests create has a username starting with this (any case) */
const PREFIX = 'caserace'

const { sessionUser } = vi.hoisted(() => ({
  sessionUser: { store: null as AsyncLocalStorage<string> | null },
}))
sessionUser.store = new AsyncLocalStorage<string>()

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({
    user: { id: sessionUser.store?.getStore() ?? 'case-race-actor' },
  })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetAt: new Date(),
    // The password confirmation gives its slot back when the password is right
    refund: async () => {},
  })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))

import { POST as ADMIN_USER_CREATE } from '../admin/users/route'
import { POST as REGISTER } from '../auth/register/route'
import { PATCH as ME_EMAIL_PATCH } from '../me/email/route'

type Result = { status: number; body: Record<string, unknown> }

function jsonRequest(method: string, body: unknown) {
  return new Request('http://localhost/api/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json() }
}

const statuses = (results: Result[]) => results.map((r) => r.status).sort()

async function removeCreatedUsers() {
  await db.user.deleteMany({
    where: {
      OR: [
        { username: { startsWith: PREFIX, mode: 'insensitive' } },
        { email: { startsWith: PREFIX, mode: 'insensitive' } },
      ],
    },
  })
}

async function cleanup() {
  await removeCreatedUsers()
  await db.user.deleteMany({ where: { id: { in: [ACTOR_ID, USER_A, USER_B] } } })
}

/** Spellings of one name that differ only in case */
const SPELLINGS = ['Bob', 'bob', 'BOB', 'bOb']

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('usernames and emails that differ only in case', () => {
  beforeAll(async () => {
    await cleanup()
    const passwordHash = hashSync(PASSWORD, 4)
    await db.user.createMany({
      data: [
        { id: ACTOR_ID, username: ACTOR_ID, name: 'Actor', passwordHash, isSystemAdmin: true },
        { id: USER_A, username: USER_A, name: 'User A', passwordHash },
        { id: USER_B, username: USER_B, name: 'User B', passwordHash },
      ],
    })
  })

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await removeCreatedUsers()
    await db.user.updateMany({ where: { id: { in: [USER_A, USER_B] } }, data: { email: null } })
  })

  afterAll(cleanup)

  it('the database has the case-insensitive unique indexes', async () => {
    const indexes = await db.$queryRawUnsafe<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'User' AND indexname LIKE 'User_%_lower_idx' ORDER BY 1`,
    )
    expect(indexes.map((index) => index.indexname)).toEqual([
      'User_email_lower_idx',
      'User_username_lower_idx',
    ])
  })

  it('POST /api/auth/register: concurrent "Bob" and "bob" create one account', async () => {
    const results = await Promise.all(
      SPELLINGS.map((spelling) =>
        REGISTER(
          jsonRequest('POST', {
            username: `${PREFIX}${spelling}`,
            name: 'Bob',
            password: NEW_PASSWORD,
          }),
        ).then(read),
      ),
    )

    expect(statuses(results)).toEqual([200, 400, 400, 400])
    for (const loser of results.filter((r) => r.status === 400)) {
      expect(loser.body.error).toMatch(/already taken/)
    }
    expect(
      await db.user.count({
        where: { username: { equals: `${PREFIX}bob`, mode: 'insensitive' } },
      }),
    ).toBe(1)
  })

  it('POST /api/auth/register: concurrent accounts for one address in two spellings', async () => {
    const results = await Promise.all(
      ['Shared@Example.com', 'shared@example.com'].map((address, index) =>
        REGISTER(
          jsonRequest('POST', {
            username: `${PREFIX}-mail-${index}`,
            name: 'Mail',
            email: `${PREFIX}-${address}`,
            password: NEW_PASSWORD,
          }),
        ).then(read),
      ),
    )

    expect(statuses(results)).toEqual([200, 400])
    expect(results.find((r) => r.status === 400)?.body.error).toMatch(/already (taken|exists)/)
    expect(
      await db.user.count({
        where: { email: { equals: `${PREFIX}-shared@example.com`, mode: 'insensitive' } },
      }),
    ).toBe(1)
  })

  it('POST /api/admin/users: concurrent "Bob" and "bob" create one account', async () => {
    const results = await Promise.all(
      SPELLINGS.map((spelling) =>
        ADMIN_USER_CREATE(
          jsonRequest('POST', {
            username: `${PREFIX}${spelling}`,
            name: 'Bob',
            password: NEW_PASSWORD,
            confirmPassword: PASSWORD,
          }),
        ).then(read),
      ),
    )

    expect(statuses(results)).toEqual([201, 400, 400, 400])
    for (const loser of results.filter((r) => r.status === 400)) {
      expect(loser.body).toEqual({ error: 'Username already exists' })
    }
    expect(
      await db.user.count({
        where: { username: { equals: `${PREFIX}bob`, mode: 'insensitive' } },
      }),
    ).toBe(1)
  })

  it('POST /api/admin/users: a second account for the same address in another case', async () => {
    const create = (username: string, email: string) =>
      ADMIN_USER_CREATE(
        jsonRequest('POST', {
          username,
          name: 'Mail',
          email,
          password: NEW_PASSWORD,
          confirmPassword: PASSWORD,
        }),
      ).then(read)

    const first = await create(`${PREFIX}-admin-mail-1`, `${PREFIX}-Admin@Example.com`)
    const second = await create(`${PREFIX}-admin-mail-2`, `${PREFIX}-admin@example.com`)

    expect(first.status).toBe(201)
    expect(second).toEqual({ status: 400, body: { error: 'Email already exists' } })
  })

  it('PATCH /api/me/email: two users changing to one address in two spellings', async () => {
    const results = (await Promise.all(
      [
        [USER_A, `${PREFIX}-Me@Example.com`],
        [USER_B, `${PREFIX}-me@example.com`],
      ].map(([userId, email]) =>
        sessionUser.store?.run(userId, () =>
          ME_EMAIL_PATCH(jsonRequest('PATCH', { email, password: PASSWORD })).then(read),
        ),
      ),
    )) as Result[]

    expect(statuses(results)).toEqual([200, 400])
    expect(results.find((r) => r.status === 400)?.body).toEqual({ error: 'Email already in use' })
  })
})
