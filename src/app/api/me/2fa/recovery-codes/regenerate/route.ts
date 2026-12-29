import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'
import { looksLikeRecoveryCode } from '@/lib/second-factor'
import { generateRecoveryCodes, hashRecoveryCodes } from '@/lib/totp'

const regenerateSchema = z.object({
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(),
  /**
   * Whether `totpCode` is a recovery code. When left out, a code that is not
   * six digits is taken to be one (recovery codes never are).
   */
  isRecoveryCode: z.boolean().optional(),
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
