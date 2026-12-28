/**
 * A stand-in for `@/lib/rate-limit` in tests that are not about rate limits.
 *
 *   vi.mock('@/lib/rate-limit', async () =>
 *     (await import('@/__tests__/utils/rate-limit-mock')).mockRateLimitModule(),
 *   )
 *
 * Every request is allowed. The result always carries `refund`: the password
 * confirmation (`requireReauth` in `@/lib/reauth`) takes its slot with
 * `{ countOnly: 'failures' }` and gives it back when the password is right, so
 * a mock without `refund` makes every route that confirms a password throw.
 *
 * To refuse a request in one test:
 *
 *   vi.mocked(consumeRateLimit).mockResolvedValueOnce(deniedRateLimit())
 */

import { vi } from 'vitest'

export interface MockRateLimitResult {
  allowed: boolean
  remaining: number
  resetAt: Date
  refund: () => Promise<void>
}

/** What consumeRateLimit resolves to for a request that may proceed. */
export function allowedRateLimit(remaining = 99): MockRateLimitResult {
  return { allowed: true, remaining, resetAt: new Date(), refund: async () => {} }
}

/** What consumeRateLimit resolves to for a request over its limit. */
export function deniedRateLimit(resetAt = new Date(Date.now() + 60_000)): MockRateLimitResult {
  return { allowed: false, remaining: 0, resetAt, refund: async () => {} }
}

/** The module to hand to `vi.mock('@/lib/rate-limit', ...)`. */
export function mockRateLimitModule() {
  return {
    consumeRateLimit: vi.fn(async () => allowedRateLimit()),
    clearRateLimit: vi.fn(async () => {}),
    cleanupExpiredRateLimits: vi.fn(async () => 0),
    getClientIp: vi.fn(() => '127.0.0.1'),
  }
}
