import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { hashPassword, validatePasswordStrength, verifyPassword } from '@/lib/password'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(1, 'New password is required'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

// PATCH /api/me/password - Change password
export async function PATCH(request: Request) {
  try {
    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      const body = await request.json()
      const parsed = changePasswordSchema.safeParse(body)

      if (!parsed.success) {
        return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
      }

      // Validate new password strength even in demo mode for UX consistency
      const passwordValidation = validatePasswordStrength(parsed.data.newPassword)
      if (!passwordValidation.valid) {
        return NextResponse.json(
          { error: 'Password does not meet requirements', details: passwordValidation.errors },
          { status: 400 },
        )
      }

      return NextResponse.json({
        success: true,
        message: 'Password changed successfully (demo mode - changes are not persisted)',
      })
    }

    const currentUser = await requireAuth()

    // Rate limiting, per user: the request headers are no identity
    const rateLimit = await consumeRateLimit(currentUser.id, 'me/password')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = changePasswordSchema.safeParse(body)

    if (!parsed.success) {
      console.error('Password change validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const { currentPassword, newPassword, totpCode, isRecoveryCode } = parsed.data

    // Verify current password and 2FA
    const authError = await requireReauth(request, currentUser, {
      password: currentPassword,
      totpCode,
      isRecoveryCode,
    })
    if (authError) return authError

    // Reject if new password is the same as current
    const user = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { passwordHash: true },
    })
    if (user?.passwordHash) {
      const isSamePassword = await verifyPassword(newPassword, user.passwordHash)
      if (isSamePassword) {
        return NextResponse.json(
          { error: 'New password must be different from your current password' },
          { status: 400 },
        )
      }
    }

    // Validate new password strength
    const passwordValidation = validatePasswordStrength(newPassword)
    if (!passwordValidation.valid) {
      return NextResponse.json(
        { error: 'Password does not meet requirements', details: passwordValidation.errors },
        { status: 400 },
      )
    }

    // Hash and update password, set passwordChangedAt to invalidate existing sessions
    // (every session that signed in before now, including the one making this request)
    const newPasswordHash = await hashPassword(newPassword)
    await db.user.update({
      where: { id: currentUser.id },
      data: {
        passwordHash: newPasswordHash,
        passwordChangedAt: new Date(),
      },
    })

    // Emit SSE event so the user's other open tabs sign out
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
      changes: { sessionInvalidated: true },
    })

    return NextResponse.json({ success: true, message: 'Password changed successfully' })
  } catch (error) {
    return handleApiError(error, 'change password')
  }
}
