import { NextResponse } from 'next/server'
import { z } from 'zod'
import { accountDeletionRefused, deleteUserAccount } from '@/lib/account-deletion'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'

const deleteAccountSchema = z.object({
  password: z.string().min(1, 'Password is required for account deletion'),
  confirmation: z.literal('DELETE MY ACCOUNT'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

// DELETE /api/me/account - Delete account
export async function DELETE(request: Request) {
  try {
    // Handle demo mode - account deletion not available
    if (isDemoMode()) {
      return NextResponse.json(
        { error: 'Account deletion is not available in demo mode' },
        { status: 400 },
      )
    }

    const currentUser = await requireAuth()

    // Per user: the request headers are no identity. A slot is given back when
    // the deletion is refused for something the user has to put right first
    // (see below), so that doing so and trying again is not counted against them.
    const rateLimit = await consumeRateLimit(currentUser.id, 'me/account/delete', {
      countOnly: 'failures',
    })
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const parsed = deleteAccountSchema.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
      return validationError(parsed)
    }

    const { password, totpCode, isRecoveryCode } = parsed.data

    // The password and, for an account with two-factor authentication, a code
    const denied = await requireReauth(request, currentUser, { password, totpCode, isRecoveryCode })
    if (denied) return denied

    // One transaction: the account and everything that goes with it are
    // deleted, or the deletion is refused with the reason and nothing changes
    const deletion = await deleteUserAccount(currentUser.id, currentUser.id)
    if (!deletion.deleted) {
      if (deletion.reason === 'sole-owner' || deletion.reason === 'last-admin') {
        await rateLimit.refund()
      }
      // The user was signed in a moment ago, so a row that is missing now was
      // deleted by another request in the meantime (the same request sent
      // twice): answered like any other write to a row that has gone
      return accountDeletionRefused(
        deletion.reason === 'not-found' ? { reason: 'gone' } : deletion,
        'own',
      )
    }

    // The tab that asked signs itself out. Tell the user's other tabs to do the
    // same; emitting this also ends the event streams the deleted user holds open.
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      tabId: request.headers.get('X-Tab-Id') || undefined,
      timestamp: Date.now(),
      changes: { sessionInvalidated: true },
    })

    return NextResponse.json({ success: true, message: 'Account deleted successfully' })
  } catch (error) {
    return handleApiError(error, 'delete account')
  }
}
