/**
 * POST /api/admin/users with concurrent requests for the same username or
 * email (real test database; the session and the rate limiter are mocked).
 *
 * The route checks for an existing user and then inserts. Two requests can
 * both pass the check; the loser of the insert used to fail with Prisma P2002
 * and a 500. It must get the same 400 a sequential duplicate gets.
 */

import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ACTOR_ID = 'create-user-race-actor'
const ACTOR_PASSWORD = 'Actor-Password-123'
const PREFIX = 'race-user-'
const CONCURRENCY = 4

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: 'create-user-race-actor' } })),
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

import { POST } from '../route'

async function createUser(overrides: Record<string, unknown>) {
  const response = await POST(
    new Request('http://localhost/api/admin/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Race',
        password: 'Race-Password-123',
        confirmPassword: ACTOR_PASSWORD,
        ...overrides,
      }),
    }),
  )
  return { status: response.status, body: await response.json() }
}

async function cleanup() {
  await db.user.deleteMany({ where: { username: { startsWith: PREFIX } } })
}

// bcrypt (12 rounds) runs once per request, and the shared database can be slow
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('POST /api/admin/users: concurrent duplicates', () => {
  beforeAll(async () => {
    await db.user.deleteMany({ where: { id: ACTOR_ID } })
    await db.user.create({
      data: {
        id: ACTOR_ID,
        username: ACTOR_ID,
        name: 'Actor',
        passwordHash: hashSync(ACTOR_PASSWORD, 4),
        isSystemAdmin: true,
      },
    })
  })

  beforeEach(async () => {
    await cleanup()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterAll(async () => {
    await cleanup()
    await db.user.deleteMany({ where: { id: ACTOR_ID } })
  })

  it('creates the user once and answers 400 to the rest (same username)', async () => {
    const username = `${PREFIX}same-name`

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, () => createUser({ username })),
    )

    const statuses = results.map((r) => r.status).sort()
    expect(statuses).toEqual([201, ...Array(CONCURRENCY - 1).fill(400)])
    for (const loser of results.filter((r) => r.status !== 201)) {
      expect(loser.body).toEqual({ error: 'Username already exists' })
    }
    expect(await db.user.count({ where: { username } })).toBe(1)
  })

  it('creates the user once and answers 400 to the rest (same email)', async () => {
    const email = `${PREFIX}shared@example.com`

    const results = await Promise.all(
      Array.from({ length: CONCURRENCY }, (_, i) =>
        createUser({ username: `${PREFIX}email-${i}`, email }),
      ),
    )

    const statuses = results.map((r) => r.status).sort()
    expect(statuses).toEqual([201, ...Array(CONCURRENCY - 1).fill(400)])
    for (const loser of results.filter((r) => r.status !== 201)) {
      expect(loser.body).toEqual({ error: 'Email already exists' })
    }
    expect(await db.user.count({ where: { email } })).toBe(1)
  })

  it('answers the same 400 to a sequential duplicate', async () => {
    const username = `${PREFIX}sequential`

    expect((await createUser({ username })).status).toBe(201)
    const second = await createUser({ username })

    expect(second.status).toBe(400)
    expect(second.body).toEqual({ error: 'Username already exists' })
  })

  it('does not hide other database errors behind "already exists"', async () => {
    const create = vi.spyOn(db.user, 'create').mockRejectedValueOnce(new Error('connection lost'))

    const result = await createUser({ username: `${PREFIX}db-down` })

    expect(result.status).toBe(500)
    create.mockRestore()
  })
})
