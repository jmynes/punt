import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'

/**
 * DELETE /api/admin/users/[username]/rate-limits - Clear rate limits for a user
 *
 * Removes every counter kept for this user, under either key a counter can
 * have: the username (sign-in: `auth/login`, `auth/2fa`) or the user's id
 * (everything a signed-in user does: password confirmations `auth/reauth`,
 * `me/password`, `me/email`, `me/2fa`, ...).
 *
 * Counters kept per client (sign-in attempts for a username that does not
 * exist, registration, password reset requests) belong to no user and are not
 * touched.
 */
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    await requireSystemAdmin()
    const { username } = await params

    if (isDemoMode()) {
      return NextResponse.json({ success: true, deleted: 0 })
    }

    const user = await db.user.findFirst({
      where: { username: equalsIgnoreCase(username) },
      select: { id: true, username: true },
    })

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    // Exact matches: counters are written under the stored username and the id
    const result = await db.rateLimit.deleteMany({
      where: { identifier: { in: [user.id, user.username] } },
    })

    return NextResponse.json({ success: true, deleted: result.count })
  } catch (error) {
    return handleApiError(error, 'reset user rate limits')
  }
}
