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
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit } from '@/lib/rate-limit'
import { verifyAndConsumeSecondFactor } from '@/lib/second-factor'
import { updateUserAndEndOtherSessions } from '@/lib/session-renewal'

const disableSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().min(1, '2FA code is required'),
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

    // Verify the user's password
    const user = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { passwordHash: true, totpEnabled: true },
    })

    if (!user?.passwordHash) {
      return NextResponse.json(
        { error: 'Cannot verify password for this account type' },
        { status: 400 },
      )
    }

    if (!user.totpEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is not enabled' },
        { status: 400 },
      )
    }

    const isValidPassword = await verifyPassword(password, user.passwordHash)
    if (!isValidPassword) {
      return NextResponse.json({ error: 'Incorrect password' }, { status: 401 })
    }

    // The form does not say which kind of code it sends: it is tried as an
    // authenticator code first, then as a recovery code. Verifying a code and
    // using it up is one atomic step, shared by every route: one code
    // authorises one request (see second-factor.ts)
    const secondFactor = await verifyAndConsumeSecondFactor(currentUser.id, totpCode, 'either')
    if (!secondFactor.ok) {
      return NextResponse.json(
        {
          error:
            secondFactor.reason === 'replayed'
              ? 'This code was already used. Please wait for a new code.'
              : 'Invalid two-factor authentication code',
        },
        { status: 401 },
      )
    }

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
