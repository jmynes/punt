import { NextResponse } from 'next/server'
import { z } from 'zod'
import { Prisma } from '@/generated/prisma/client'
import { afterResponse } from '@/lib/after-response'
import { handleApiError, validationError } from '@/lib/api-utils'
import { renewCurrentSession } from '@/lib/auth'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { requireReauth } from '@/lib/reauth'
import { updateUserAndEndOtherSessions } from '@/lib/session-renewal'

const reset2faSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

/**
 * DELETE /api/admin/users/[username]/2fa - Admin reset user's 2FA
 * Disables 2FA and clears all TOTP data for the specified user.
 * Requires admin password confirmation and, if the admin has 2FA enabled,
 * a code from the admin (an authenticator code, or a recovery code with
 * `isRecoveryCode: true`). The code is used up by the request.
 *
 * Every session of the user is signed out. When administrators reset their own,
 * the session making this request is kept (see session-renewal.ts).
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    const admin = await requireSystemAdmin()
    const { username } = await params

    if (isDemoMode()) {
      return NextResponse.json({ success: true })
    }

    // Parse and validate the request body
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json(
        { error: 'Password confirmation is required to reset 2FA' },
        { status: 400 },
      )
    }

    const parsed = reset2faSchema.safeParse(body)
    if (!parsed.success) {
      return validationError(parsed)
    }

    const { password, totpCode, isRecoveryCode } = parsed.data

    // Verify the admin's password and second factor
    const denied = await requireReauth(request, admin, { password, totpCode, isRecoveryCode })
    if (denied) return denied

    // Find the target user
    const targetUser = await db.user.findFirst({
      where: { username: equalsIgnoreCase(username) },
      select: { id: true, totpEnabled: true },
    })

    if (!targetUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    if (!targetUser.totpEnabled) {
      return NextResponse.json(
        { error: 'Two-factor authentication is not enabled for this user' },
        { status: 400 },
      )
    }

    // Disable 2FA and clear all TOTP data, and sign the user out everywhere
    // by moving passwordChangedAt.
    const cleared = {
      totpEnabled: false,
      totpSecret: null,
      totpRecoveryCodes: Prisma.DbNull,
      totpLastUsedAt: null,
    }
    const resetsOwn = targetUser.id === admin.id
    if (resetsOwn) {
      // An administrator resetting their own two-factor authentication is in
      // the position of a user switching it off: their other sessions end, and
      // the one they are working in is kept (its cookie is re-issued in the
      // response), as POST /api/me/2fa/disable does.
      const renewal = await updateUserAndEndOtherSessions(targetUser.id, cleared)
      await renewCurrentSession(renewal)
    } else {
      await db.user.update({
        where: { id: targetUser.id },
        data: { ...cleared, passwordChangedAt: new Date() },
      })
    }

    // Emit SSE event to update admin UI and force target user to sign out.
    // After the response when the acting browser keeps its session, so that
    // its other tabs look only once the re-issued cookie has arrived.
    const tabId = request.headers.get('X-Tab-Id') || undefined
    const notify = () =>
      projectEvents.emitUserEvent({
        type: 'user.updated',
        userId: targetUser.id,
        tabId,
        timestamp: Date.now(),
        changes: {
          totpEnabled: false,
          sessionInvalidated: true,
        },
      })
    if (resetsOwn) {
      afterResponse(notify)
    } else {
      notify()
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'reset user 2FA')
  }
}
