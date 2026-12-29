import { NextResponse } from 'next/server'
import { z } from 'zod'
import { Prisma } from '@/generated/prisma/client'
import { afterResponse } from '@/lib/after-response'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { renewCurrentSession } from '@/lib/auth'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'
import { looksLikeRecoveryCode } from '@/lib/second-factor'
import { updateUserAndEndOtherSessions } from '@/lib/session-renewal'

const disableSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(),
  /**
   * Whether `totpCode` is a recovery code. When left out, a code that is not
   * six digits is taken to be one (recovery codes never are).
   */
  isRecoveryCode: z.boolean().optional(),
})

/**
 * POST /api/me/2fa/disable - Disable 2FA (requires password + TOTP or recovery code)
 *
 * Disabling signs out every other session of the user; the one making this
 * request stays signed in (see session-renewal.ts).
 */
export async function POST(request: Request) {
  try {
    if (isDemoMode()) {
      return NextResponse.json({ disabled: true })
    }

    const currentUser = await requireAuth()

    // Rate limit 2FA disable attempts
    const rateLimit = await consumeRateLimit(currentUser.id, 'me/2fa')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = disableSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { password, totpCode } = parsed.data

    const user = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { totpEnabled: true },
    })

    if (!user?.totpEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is not enabled' },
        { status: 400 },
      )
    }

    // The password and a code, which is used up: one code authorises one
    // request (see reauth.ts and second-factor.ts)
    const denied = await requireReauth(request, currentUser, {
      password,
      totpCode,
      isRecoveryCode: parsed.data.isRecoveryCode ?? looksLikeRecoveryCode(totpCode),
    })
    if (denied) return denied

    // Disable 2FA and clear all TOTP data. Every session the user has is signed
    // out with it, as when it is enabled: the account's sign-in requirements
    // changed, and only the session that changed them is known to be the user's.
    const renewal = await updateUserAndEndOtherSessions(currentUser.id, {
      totpEnabled: false,
      totpSecret: null,
      totpRecoveryCodes: Prisma.DbNull,
      totpLastUsedAt: null,
    })
    // This request's own session is kept: its cookie is re-issued in the response
    await renewCurrentSession(renewal)

    // Tell the user's other tabs and browsers to check their session (the ones
    // signed out leave for the login page at once), and update the 2FA badge in
    // the admin users list. Sent after the response, so that the tabs sharing
    // this browser's cookie look only once the re-issued cookie has arrived.
    const tabId = request.headers.get('X-Tab-Id') || undefined
    afterResponse(() =>
      projectEvents.emitUserEvent({
        type: 'user.updated',
        userId: currentUser.id,
        tabId,
        timestamp: Date.now(),
        changes: { totpEnabled: false, sessionInvalidated: true },
      }),
    )

    return NextResponse.json({ disabled: true })
  } catch (error) {
    return handleApiError(error, 'disable 2FA')
  }
}
