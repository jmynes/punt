import { NextResponse } from 'next/server'
import { z } from 'zod'
import { Prisma } from '@/generated/prisma/client'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit } from '@/lib/rate-limit'
import {
  decryptTotpSecret,
  markRecoveryCodeUsed,
  verifyRecoveryCode,
  verifyTotpToken,
} from '@/lib/totp'

const disableSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().min(1, '2FA code is required'),
})

/**
 * POST /api/me/2fa/disable - Disable 2FA (requires password + TOTP or recovery code)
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
      select: { passwordHash: true, totpEnabled: true, totpSecret: true, totpRecoveryCodes: true },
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

    // Try TOTP code first, then fall back to recovery code
    let isValid = false

    if (user.totpSecret) {
      try {
        const secret = decryptTotpSecret(user.totpSecret)
        isValid = verifyTotpToken(totpCode, secret)
      } catch {
        // Not a valid TOTP token (e.g. wrong length), will try recovery code
      }
    }

    if (!isValid && user.totpRecoveryCodes) {
      const recoveryIndex = await verifyRecoveryCode(totpCode, user.totpRecoveryCodes)
      if (recoveryIndex >= 0) {
        // Mark recovery code as used before disabling (in case disable fails)
        const updatedCodes = markRecoveryCodeUsed(user.totpRecoveryCodes, recoveryIndex)
        await db.user.update({
          where: { id: currentUser.id },
          data: { totpRecoveryCodes: updatedCodes },
        })
        isValid = true
      }
    }

    if (!isValid) {
      return NextResponse.json({ error: 'Invalid two-factor authentication code' }, { status: 401 })
    }

    // Disable 2FA and clear all TOTP data
    await db.user.update({
      where: { id: currentUser.id },
      data: {
        totpEnabled: false,
        totpSecret: null,
        totpRecoveryCodes: Prisma.DbNull,
        totpLastUsedAt: null,
      },
    })

    // Emit SSE event for admin users list to update 2FA badge
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      timestamp: Date.now(),
      changes: { totpEnabled: false },
    })

    return NextResponse.json({ disabled: true })
  } catch (error) {
    return handleApiError(error, 'disable 2FA')
  }
}
