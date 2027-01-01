import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as rateLimitModule from '../rate-limit'
import {
  cleanupExpiredRateLimits,
  clearRateLimit,
  consumeRateLimit,
  getClientIp,
  RATE_LIMITS,
} from '../rate-limit'

// Unit tests with a mocked database: how results are mapped and which queries
// are issued. Counting, windows and concurrency are tested against a real
// database in rate-limit.db.test.ts.
vi.mock('@/lib/db', () => ({
  db: {
    $queryRaw: vi.fn(),
    rateLimit: {
      deleteMany: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}))

import { db } from '@/lib/db'

// biome-ignore lint/suspicious/noExplicitAny: partial mock for testing
const mockDb = vi.mocked(db) as any

const NOW = new Date('2026-12-28T12:00:00.000Z')

describe('Rate Limit Configuration', () => {
  it('should have rate limits for login', () => {
    expect(RATE_LIMITS['auth/login']).toEqual({
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
  })

  it('should have rate limits for registration', () => {
    expect(RATE_LIMITS['auth/register']).toEqual({
      limit: 5,
      windowMs: 60 * 60 * 1000,
    })
  })

  it('should have rate limits for password reset', () => {
    expect(RATE_LIMITS['auth/forgot-password']).toEqual({
      limit: 3,
      windowMs: 60 * 60 * 1000,
    })
  })

  it('should have rate limits for email verification', () => {
    expect(RATE_LIMITS['auth/verify-email']).toEqual({
      limit: 10,
      windowMs: 15 * 60 * 1000,
    })
  })

  it('should have rate limits for password change', () => {
    expect(RATE_LIMITS['me/password']).toEqual({
      limit: 5,
      windowMs: 15 * 60 * 1000,
    })
  })

  it('should have rate limits for account deletion', () => {
    expect(RATE_LIMITS['me/account/delete']).toEqual({
      limit: 3,
      windowMs: 60 * 60 * 1000,
    })
  })
})

describe('module surface', () => {
  it('offers no way to look at a limit without counting toward it', () => {
    // PUNT-448: a check-only function let 15 call sites check a limit that
    // nothing ever incremented. Checking and counting are one call now.
    expect(Object.keys(rateLimitModule).sort()).toEqual([
      'RATE_LIMITS',
      'cleanupExpiredRateLimits',
      'clearRateLimit',
      'consumeRateLimit',
      'getClientIp',
    ])
  })
})

describe('consumeRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 0 })
    mockDb.rateLimit.updateMany.mockResolvedValue({ count: 1 })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('allows the request when the statement returns the updated counter', async () => {
    const windowStart = new Date(NOW.getTime() - 60_000)
    mockDb.$queryRaw.mockResolvedValue([{ count: 3, windowStartMs: windowStart.getTime() }])

    const result = await consumeRateLimit('127.0.0.1', 'auth/login')

    expect(result).toEqual({
      allowed: true,
      remaining: 7,
      resetAt: new Date(windowStart.getTime() + RATE_LIMITS['auth/login'].windowMs),
    })
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(1)
    expect(mockDb.rateLimit.findUnique).not.toHaveBeenCalled()
  })

  it('passes the key, the limit and UTC timestamps to a single statement', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ count: 1, windowStartMs: NOW.getTime() }])

    await consumeRateLimit('user-1', 'auth/register')

    const [strings, ...values] = mockDb.$queryRaw.mock.calls[0]
    const sql = strings.join('?')
    expect(sql).toContain('UPDATE "RateLimit" SET')
    expect(sql).toContain('INSERT INTO "RateLimit"')
    expect(sql).toContain('ON CONFLICT ("identifier", "endpoint") DO NOTHING')
    expect(values).toEqual(
      expect.arrayContaining([
        'user-1',
        'auth/register',
        RATE_LIMITS['auth/register'].limit,
        '2026-12-28 12:00:00.000', // window start: now
        '2026-12-28 11:00:00.000', // windows that started by then have expired
      ]),
    )
  })

  it('denies the request when no slot is taken and the live counter is at its limit', async () => {
    const windowStart = new Date(NOW.getTime() - 5 * 60_000)
    mockDb.$queryRaw.mockResolvedValue([])
    mockDb.rateLimit.findUnique.mockResolvedValue({ count: 10, windowStart })

    const result = await consumeRateLimit('127.0.0.1', 'auth/login')

    expect(result).toEqual({
      allowed: false,
      remaining: 0,
      resetAt: new Date(windowStart.getTime() + RATE_LIMITS['auth/login'].windowMs),
    })
  })

  it.each([
    ['another request created the counter first', { count: 1, windowStart: NOW }],
    ['the counter was cleared in between', null],
    [
      'the window ended in between',
      { count: 10, windowStart: new Date(NOW.getTime() - 15 * 60_000) },
    ],
  ])('tries again when no slot is taken because %s', async (_reason, counter) => {
    mockDb.$queryRaw
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ count: 2, windowStartMs: NOW.getTime() }])
    mockDb.rateLimit.findUnique.mockResolvedValue(counter)

    const result = await consumeRateLimit('127.0.0.1', 'auth/login')

    expect(result.allowed).toBe(true)
    expect(result.remaining).toBe(8)
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(2)
  })

  it('denies, rather than letting a request through uncounted, if it never gets a slot', async () => {
    mockDb.$queryRaw.mockResolvedValue([])
    mockDb.rateLimit.findUnique.mockResolvedValue(null)

    const result = await consumeRateLimit('127.0.0.1', 'auth/login')

    expect(result).toEqual({
      allowed: false,
      remaining: 0,
      resetAt: new Date(NOW.getTime() + RATE_LIMITS['auth/login'].windowMs),
    })
    expect(mockDb.$queryRaw).toHaveBeenCalledTimes(3)
  })

  it('has no refund unless only failures are being counted', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ count: 1, windowStartMs: NOW.getTime() }])

    const result = await consumeRateLimit('127.0.0.1', 'auth/register')

    expect(result).not.toHaveProperty('refund')
  })

  it('sweeps expired counters at most once a minute, and survives the sweep failing', async () => {
    mockDb.$queryRaw.mockResolvedValue([{ count: 1, windowStartMs: NOW.getTime() }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    vi.setSystemTime(new Date(NOW.getTime() + 10 * 60_000))
    await consumeRateLimit('127.0.0.1', 'auth/register')
    await consumeRateLimit('127.0.0.1', 'auth/register')
    expect(mockDb.rateLimit.deleteMany).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date(NOW.getTime() + 11 * 60_000 + 1))
    mockDb.rateLimit.deleteMany.mockRejectedValueOnce(new Error('connection lost'))
    const result = await consumeRateLimit('127.0.0.1', 'auth/register')

    expect(mockDb.rateLimit.deleteMany).toHaveBeenCalledTimes(2)
    expect(result.allowed).toBe(true)
    warn.mockRestore()
  })
})

describe("consumeRateLimit with countOnly: 'failures'", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 0 })
    mockDb.rateLimit.updateMany.mockResolvedValue({ count: 1 })
  })

  it('refunds the slot from the window it was taken in, once', async () => {
    const windowStart = new Date(Date.now() - 60_000)
    mockDb.$queryRaw.mockResolvedValue([{ count: 4, windowStartMs: windowStart.getTime() }])

    const attempt = await consumeRateLimit('alice', 'auth/login', { countOnly: 'failures' })
    await attempt.refund()
    await attempt.refund()

    expect(attempt.allowed).toBe(true)
    expect(mockDb.rateLimit.updateMany).toHaveBeenCalledTimes(1)
    expect(mockDb.rateLimit.updateMany).toHaveBeenCalledWith({
      where: { identifier: 'alice', endpoint: 'auth/login', windowStart, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    })
  })

  it('has nothing to refund when the attempt was denied', async () => {
    mockDb.$queryRaw.mockResolvedValue([])
    mockDb.rateLimit.findUnique.mockResolvedValue({ count: 10, windowStart: new Date() })

    const attempt = await consumeRateLimit('alice', 'auth/login', { countOnly: 'failures' })
    await attempt.refund()

    expect(attempt.allowed).toBe(false)
    expect(mockDb.rateLimit.updateMany).not.toHaveBeenCalled()
  })
})

describe('cleanupExpiredRateLimits', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("judges every counter by its own endpoint's window", async () => {
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 4 })

    const deleted = await cleanupExpiredRateLimits()

    expect(deleted).toBe(4)
    const { where } = mockDb.rateLimit.deleteMany.mock.calls[0][0]
    const cutoffFor = (endpoint: string) =>
      where.OR.find((clause: { endpoint: { in?: string[] } | string }) =>
        typeof clause.endpoint === 'string' ? false : clause.endpoint.in?.includes(endpoint),
      ).windowStart.lte
    expect(cutoffFor('admin/users')).toEqual(new Date(NOW.getTime() - 60 * 1000))
    expect(cutoffFor('auth/login')).toEqual(new Date(NOW.getTime() - 15 * 60 * 1000))
    expect(cutoffFor('auth/register')).toEqual(new Date(NOW.getTime() - 60 * 60 * 1000))
    // Counters left behind by endpoints that no longer exist
    expect(where.OR).toContainEqual({
      endpoint: { notIn: [...Object.keys(RATE_LIMITS), 'undo-token/used', 'session/revoked'] },
      windowStart: { lte: new Date(NOW.getTime() - 60 * 60 * 1000) },
    })
  })

  it('keeps the record of a used undo token until the token has expired', async () => {
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 0 })

    await cleanupExpiredRateLimits()

    // These rows are no counters: their windowStart is when the token expires,
    // and a record must outlive its token or the token would work a second time
    const { where } = mockDb.rateLimit.deleteMany.mock.calls[0][0]
    expect(where.OR).toContainEqual({
      endpoint: 'undo-token/used',
      windowStart: { lte: NOW },
    })
  })

  it('keeps the record of a signed-out session until its cookies have expired', async () => {
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 0 })

    await cleanupExpiredRateLimits()

    // windowStart is when the last copy of the session's cookie expires
    const { where } = mockDb.rateLimit.deleteMany.mock.calls[0][0]
    expect(where.OR).toContainEqual({
      endpoint: 'session/revoked',
      windowStart: { lte: NOW },
    })
  })
})

describe('clearRateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should delete rate limit record for identifier and endpoint', async () => {
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 1 })

    await clearRateLimit('testuser', 'auth/login')

    expect(mockDb.rateLimit.deleteMany).toHaveBeenCalledWith({
      where: { identifier: 'testuser', endpoint: 'auth/login' },
    })
  })
})

describe('getClientIp', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetModules()
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('should use X-Forwarded-For when TRUST_PROXY is true', () => {
    process.env.TRUST_PROXY = 'true'
    const request = new Request('http://localhost', {
      headers: {
        'X-Forwarded-For': '203.0.113.50, 70.41.3.18, 150.172.238.178',
      },
    })

    const ip = getClientIp(request)

    expect(ip).toBe('203.0.113.50')
  })

  it('should use X-Real-IP when X-Forwarded-For is absent', () => {
    process.env.TRUST_PROXY = 'true'
    const request = new Request('http://localhost', {
      headers: {
        'X-Real-IP': '203.0.113.50',
      },
    })

    const ip = getClientIp(request)

    expect(ip).toBe('203.0.113.50')
  })

  it('should NOT trust proxy headers when TRUST_PROXY is false', () => {
    process.env.TRUST_PROXY = 'false'
    const request = new Request('http://localhost', {
      headers: {
        'X-Forwarded-For': '203.0.113.50',
        'User-Agent': 'TestAgent',
        'Accept-Language': 'en-US',
      },
    })

    const ip = getClientIp(request)

    expect(ip.startsWith('fingerprint:')).toBe(true)
    expect(ip).not.toBe('203.0.113.50')
  })

  it('should use fingerprint when TRUST_PROXY is not set', () => {
    delete process.env.TRUST_PROXY
    const request = new Request('http://localhost', {
      headers: {
        'User-Agent': 'TestAgent',
        'Accept-Language': 'en-US',
      },
    })

    const ip = getClientIp(request)

    expect(ip.startsWith('fingerprint:')).toBe(true)
  })

  it('should generate different fingerprints for different clients', () => {
    delete process.env.TRUST_PROXY
    const request1 = new Request('http://localhost', {
      headers: {
        'User-Agent': 'Chrome/100',
        'Accept-Language': 'en-US',
      },
    })
    const request2 = new Request('http://localhost', {
      headers: {
        'User-Agent': 'Firefox/98',
        'Accept-Language': 'de-DE',
      },
    })

    const ip1 = getClientIp(request1)
    const ip2 = getClientIp(request2)

    expect(ip1).not.toBe(ip2)
  })

  it('should generate consistent fingerprint for same client', () => {
    delete process.env.TRUST_PROXY
    const headers = {
      'User-Agent': 'TestAgent',
      'Accept-Language': 'en-US',
      'Accept-Encoding': 'gzip, deflate',
    }
    const request1 = new Request('http://localhost', { headers })
    const request2 = new Request('http://localhost', { headers })

    const ip1 = getClientIp(request1)
    const ip2 = getClientIp(request2)

    expect(ip1).toBe(ip2)
  })
})
