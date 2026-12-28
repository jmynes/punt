/**
 * Integration tests for the rate limiter (real test database).
 *
 * The limiter's correctness is a property of the SQL it runs, so these tests
 * use the database rather than a mock: counting, window expiry, isolation
 * between keys, and behaviour when many requests arrive at once.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import {
  cleanupExpiredRateLimits,
  clearRateLimit,
  consumeRateLimit,
  RATE_LIMITS,
  type RateLimitEndpoint,
} from '@/lib/rate-limit'

// Every allowed request is a committed write. That takes a millisecond or two
// normally, but far longer when the database host is busy.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ID = 'rl-test-client'

/** Move a counter's window into the past, as if it had started `ageMs` ago. */
async function ageWindow(identifier: string, endpoint: RateLimitEndpoint, ageMs: number) {
  await db.rateLimit.update({
    where: { identifier_endpoint: { identifier, endpoint } },
    data: { windowStart: new Date(Date.now() - ageMs) },
  })
}

async function counter(identifier: string, endpoint: RateLimitEndpoint) {
  return db.rateLimit.findUnique({ where: { identifier_endpoint: { identifier, endpoint } } })
}

describe('consumeRateLimit', () => {
  beforeEach(async () => {
    await db.rateLimit.deleteMany()
  })

  it('counts every call and denies once the limit is used up', async () => {
    const { limit } = RATE_LIMITS['auth/register'] // 5 per hour
    const results = []
    for (let i = 0; i < limit + 2; i++) {
      results.push(await consumeRateLimit(ID, 'auth/register'))
    }

    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false, false])
    expect(results.map((r) => r.remaining)).toEqual([4, 3, 2, 1, 0, 0, 0])
  })

  it('never stores a count above the limit, however long a client keeps trying', async () => {
    const { limit } = RATE_LIMITS['auth/forgot-password'] // 3 per hour
    for (let i = 0; i < limit + 10; i++) {
      await consumeRateLimit(ID, 'auth/forgot-password')
    }

    expect((await counter(ID, 'auth/forgot-password'))?.count).toBe(limit)
  })

  it('starts the window at the first request and reports when it ends', async () => {
    const { limit, windowMs } = RATE_LIMITS['me/password']
    const before = Date.now()
    const first = await consumeRateLimit(ID, 'me/password')
    const after = Date.now()

    // The stored instant is "now", whatever time zone the database session uses.
    const row = await counter(ID, 'me/password')
    expect(row?.windowStart.getTime()).toBeGreaterThanOrEqual(before - 1)
    expect(row?.windowStart.getTime()).toBeLessThanOrEqual(after + 1)
    expect(first.resetAt.getTime()).toBe((row?.windowStart.getTime() ?? 0) + windowMs)

    // Later requests, allowed or denied, neither move nor extend the window.
    let last = first
    for (let i = 0; i < limit + 1; i++) {
      last = await consumeRateLimit(ID, 'me/password')
    }
    expect(last.allowed).toBe(false)
    expect(last.resetAt.getTime()).toBe(first.resetAt.getTime())
    expect((await counter(ID, 'me/password'))?.windowStart.getTime()).toBe(
      row?.windowStart.getTime(),
    )
  })

  it('keeps a separate counter for each identifier and for each endpoint', async () => {
    const { limit } = RATE_LIMITS['me/password']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'me/password')
    }

    expect((await consumeRateLimit(ID, 'me/password')).allowed).toBe(false)
    expect((await consumeRateLimit('rl-test-other-client', 'me/password')).allowed).toBe(true)
    expect((await consumeRateLimit(ID, 'me/email')).allowed).toBe(true)
  })

  it('lets exactly `limit` of 20 simultaneous requests through', async () => {
    const { limit } = RATE_LIMITS['auth/register'] // 5

    const results = await Promise.all(
      Array.from({ length: 20 }, () => consumeRateLimit(ID, 'auth/register')),
    )

    expect(results.filter((r) => r.allowed)).toHaveLength(limit)
    expect(results.filter((r) => !r.allowed)).toHaveLength(20 - limit)
    // Each allowed request saw a different remaining count: none shared a slot.
    expect(
      results
        .filter((r) => r.allowed)
        .map((r) => r.remaining)
        .sort(),
    ).toEqual([0, 1, 2, 3, 4])
    expect((await counter(ID, 'auth/register'))?.count).toBe(limit)
    expect(await db.rateLimit.count({ where: { identifier: ID } })).toBe(1)
  })

  it('allows requests again once the window has passed', async () => {
    const { limit, windowMs } = RATE_LIMITS['me/password']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'me/password')
    }
    expect((await consumeRateLimit(ID, 'me/password')).allowed).toBe(false)

    await ageWindow(ID, 'me/password', windowMs + 1000)
    const result = await consumeRateLimit(ID, 'me/password')

    expect(result.allowed).toBe(true)
    expect(result.remaining).toBe(limit - 1)
    const row = await counter(ID, 'me/password')
    expect(row?.count).toBe(1)
    expect(Date.now() - (row?.windowStart.getTime() ?? 0)).toBeLessThan(5000)
  })

  it('still denies just before the window ends', async () => {
    const { limit, windowMs } = RATE_LIMITS['me/password']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'me/password')
    }

    await ageWindow(ID, 'me/password', windowMs - 5000)

    expect((await consumeRateLimit(ID, 'me/password')).allowed).toBe(false)
  })

  it('lets only `limit` through when an expired window is restarted by simultaneous requests', async () => {
    const { limit, windowMs } = RATE_LIMITS['auth/register']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'auth/register')
    }
    await ageWindow(ID, 'auth/register', windowMs + 1000)

    const results = await Promise.all(
      Array.from({ length: 20 }, () => consumeRateLimit(ID, 'auth/register')),
    )

    expect(results.filter((r) => r.allowed)).toHaveLength(limit)
  })

  it('does not let activity on a short-window endpoint erase a long-window counter', async () => {
    // Registration is limited per hour. Half an hour in, the counter must survive
    // requests to endpoints whose own windows are 15 minutes and 1 minute.
    const { limit } = RATE_LIMITS['auth/register']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'auth/register')
    }
    await ageWindow(ID, 'auth/register', 30 * 60 * 1000)

    await consumeRateLimit('rl-test-other-client', 'auth/login')
    await consumeRateLimit('rl-test-other-client', 'admin/users')
    await cleanupExpiredRateLimits()

    expect((await counter(ID, 'auth/register'))?.count).toBe(limit)
    expect((await consumeRateLimit(ID, 'auth/register')).allowed).toBe(false)
  })
})

describe("consumeRateLimit with countOnly: 'failures'", () => {
  beforeEach(async () => {
    await db.rateLimit.deleteMany()
  })

  it('counts the attempt unless it is refunded', async () => {
    const { limit } = RATE_LIMITS['auth/login'] // 10 per 15 minutes
    for (let i = 0; i < limit; i++) {
      const attempt = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
      expect(attempt.allowed).toBe(true)
      // a failed login: nothing more to do
    }

    const blocked = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    expect(blocked.allowed).toBe(false)
    expect(blocked.remaining).toBe(0)
  })

  it('gives the slot back when a successful attempt is refunded', async () => {
    const { limit } = RATE_LIMITS['auth/login']
    for (let i = 0; i < limit * 3; i++) {
      const attempt = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
      expect(attempt.allowed).toBe(true)
      await attempt.refund()
    }

    expect((await counter(ID, 'auth/login'))?.count).toBe(0)
  })

  it('keeps earlier failures when a later success is refunded', async () => {
    for (let i = 0; i < 3; i++) {
      await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    }

    const success = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    await success.refund()

    expect((await counter(ID, 'auth/login'))?.count).toBe(3)
  })

  it('refunds at most once per attempt', async () => {
    await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    const attempt = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })

    await attempt.refund()
    await attempt.refund()

    expect((await counter(ID, 'auth/login'))?.count).toBe(2)
  })

  it('does nothing when a denied attempt is refunded', async () => {
    const { limit } = RATE_LIMITS['auth/2fa']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'auth/2fa', { countOnly: 'failures' })
    }

    const denied = await consumeRateLimit(ID, 'auth/2fa', { countOnly: 'failures' })
    await denied.refund()

    expect((await counter(ID, 'auth/2fa'))?.count).toBe(limit)
  })

  it('does not refund into a window that started after the attempt', async () => {
    const { windowMs } = RATE_LIMITS['auth/login']
    const attempt = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    await ageWindow(ID, 'auth/login', windowMs + 1000)
    await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' }) // a failure in a new window

    await attempt.refund()

    expect((await counter(ID, 'auth/login'))?.count).toBe(1)
  })

  it('does nothing when the counter was cleared before the refund', async () => {
    const attempt = await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    await clearRateLimit(ID, 'auth/login')

    await expect(attempt.refund()).resolves.toBeUndefined()
    expect(await counter(ID, 'auth/login')).toBeNull()
  })

  it('lets exactly `limit` of 20 simultaneous attempts through, before any of them has failed', async () => {
    const { limit } = RATE_LIMITS['auth/2fa'] // 5

    const attempts = await Promise.all(
      Array.from({ length: 20 }, () => consumeRateLimit(ID, 'auth/2fa', { countOnly: 'failures' })),
    )

    expect(attempts.filter((a) => a.allowed)).toHaveLength(limit)
  })
})

describe('clearRateLimit', () => {
  beforeEach(async () => {
    await db.rateLimit.deleteMany()
  })

  it('removes one counter, so the next request is allowed again', async () => {
    const { limit } = RATE_LIMITS['auth/login']
    for (let i = 0; i < limit; i++) {
      await consumeRateLimit(ID, 'auth/login', { countOnly: 'failures' })
    }
    await consumeRateLimit(ID, 'auth/2fa', { countOnly: 'failures' })

    await clearRateLimit(ID, 'auth/login')

    expect(await counter(ID, 'auth/login')).toBeNull()
    expect((await counter(ID, 'auth/2fa'))?.count).toBe(1)
    expect((await consumeRateLimit(ID, 'auth/login')).allowed).toBe(true)
  })
})

describe('cleanupExpiredRateLimits', () => {
  beforeEach(async () => {
    await db.rateLimit.deleteMany()
  })

  it("deletes counters whose own endpoint's window has passed, and no others", async () => {
    await consumeRateLimit('rl-expired-short', 'admin/users') // 1 minute window
    await consumeRateLimit('rl-live-short', 'admin/users')
    await consumeRateLimit('rl-expired-long', 'auth/register') // 1 hour window
    await consumeRateLimit('rl-live-long', 'auth/register')
    await ageWindow('rl-expired-short', 'admin/users', 2 * 60 * 1000)
    await ageWindow('rl-expired-long', 'auth/register', 61 * 60 * 1000)
    await ageWindow('rl-live-long', 'auth/register', 59 * 60 * 1000)

    await cleanupExpiredRateLimits()

    const left = await db.rateLimit.findMany({ select: { identifier: true } })
    expect(left.map((r) => r.identifier).sort()).toEqual(['rl-live-long', 'rl-live-short'])
  })
})
