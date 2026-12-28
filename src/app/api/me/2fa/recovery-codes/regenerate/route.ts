import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit } from '@/lib/rate-limit'
import {
  decryptTotpSecret,
  generateRecoveryCodes,
  hashRecoveryCodes,
  markRecoveryCodeUsed,
  verifyRecoveryCode,
  verifyTotpToken,
} from '@/lib/totp'

const regenerateSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().min(1, '2FA code is required'),
})

/**
 * POST /api/me/2fa/recovery-codes/regenerate - Generate new recovery codes
 * Invalidates all old recovery codes. Accepts TOTP code or recovery code.
 */
export async function POST(request: Request) {
  try {
    if (isDemoMode()) {
      return NextResponse.json({
        recoveryCodes: [
          'ABCDE-12345',
          'FGHIJ-67890',
          'KLMNO-11111',
          'PQRST-22222',
          'UVWXY-33333',
          'ZABCD-44444',
          'EFGHI-55555',
          'JKLMN-66666',
        ],
      })
    }

    const currentUser = await requireAuth()

    // Rate limit recovery code regeneration attempts
    const rateLimit = await consumeRateLimit(currentUser.id, 'me/2fa')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = regenerateSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { password, totpCode } = parsed.data

    // Verify password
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
        // Mark recovery code as used (old codes will be replaced anyway, but
        // this prevents reuse if the regeneration somehow fails later)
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

    // Generate new recovery codes
    const recoveryCodes = generateRecoveryCodes()
    const hashedCodes = await hashRecoveryCodes(recoveryCodes)

    // Update recovery codes (invalidates old ones)
    await db.user.update({
      where: { id: currentUser.id },
      data: { totpRecoveryCodes: hashedCodes },
    })

    return NextResponse.json({ recoveryCodes })
  } catch (error) {
    return handleApiError(error, 'regenerate recovery codes')
  }
}
