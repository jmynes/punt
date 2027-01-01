/**
 * DELETE /api/admin/rate-limits clears every rate limit counter, and nothing
 * else that is kept in the same table (real handler and test database; only
 * the session is a stand-in).
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { RATE_LIMITS } from '@/lib/rate-limit'
import { REVOKED_SESSION_ENDPOINT } from '@/lib/session-revocation'
import { USED_UNDO_TOKEN_ENDPOINT } from '@/lib/undo-token-store'

vi.mock('@/lib/auth-helpers', () => ({
  requireSystemAdmin: vi.fn(async () => ({ id: 'clear-limits-admin', isSystemAdmin: true })),
}))

import { DELETE } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PREFIX = 'clear-limits-'
const rows = async () =>
  (
    await db.rateLimit.findMany({
      where: { identifier: { startsWith: PREFIX } },
      orderBy: { endpoint: 'asc' },
    })
  ).map((row) => row.endpoint)

const cleanup = () => db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })

beforeEach(async () => {
  await cleanup()
  await db.rateLimit.createMany({
    data: [
      // Counters: by username, by user id, by client
      ...Object.keys(RATE_LIMITS).map((endpoint) => ({ identifier: `${PREFIX}who`, endpoint })),
      // Records that only share the table
      { identifier: `${PREFIX}token`, endpoint: USED_UNDO_TOKEN_ENDPOINT },
      { identifier: `${PREFIX}session`, endpoint: REVOKED_SESSION_ENDPOINT },
    ],
  })
})
afterAll(cleanup)

describe('DELETE /api/admin/rate-limits', () => {
  it('clears the counters of every limit, not only those of sign-in', async () => {
    expect(Object.keys(RATE_LIMITS)).toContain('auth/reauth')

    const response = await DELETE()

    expect(response.status).toBe(200)
    expect((await response.json()).deleted).toBeGreaterThanOrEqual(Object.keys(RATE_LIMITS).length)
    // Used undo tokens and signed-out sessions are not counters: they stay
    expect(await rows()).toEqual([REVOKED_SESSION_ENDPOINT, USED_UNDO_TOKEN_ENDPOINT].sort())
  })
})
