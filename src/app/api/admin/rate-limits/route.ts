import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { RATE_LIMITS } from '@/lib/rate-limit'

/**
 * DELETE /api/admin/rate-limits - Clear every rate limit counter
 *
 * Removes the counters of all limits (`RATE_LIMITS`), whoever they are kept
 * for: a username (sign-in), a user id (password confirmations, `me/*`, adding
 * members) or a client (registration, password reset requests).
 *
 * The table holds two other kinds of rows, which are records and not counters
 * and are left alone: used undo tokens and signed-out sessions. Removing
 * those would let a token be used twice, or a signed-out session back in.
 */
export async function DELETE() {
  try {
    await requireSystemAdmin()

    if (isDemoMode()) {
      return NextResponse.json({ success: true, deleted: 0 })
    }

    const result = await db.rateLimit.deleteMany({
      where: { endpoint: { in: Object.keys(RATE_LIMITS) } },
    })

    return NextResponse.json({ success: true, deleted: result.count })
  } catch (error) {
    return handleApiError(error, 'clear rate limits')
  }
}
