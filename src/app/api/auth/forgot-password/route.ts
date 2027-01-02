import { NextResponse } from 'next/server'
import { z } from 'zod'
import { afterResponse } from '@/lib/after-response'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import {
  generateToken,
  getAppUrl,
  getExpirationDate,
  hashToken,
  isEmailFeatureEnabled,
  sendPasswordResetEmail,
  TOKEN_EXPIRY,
} from '@/lib/email'
import { logger } from '@/lib/logger'
import { consumeRateLimit, getClientIp } from '@/lib/rate-limit'

const forgotPasswordSchema = z.object({
  email: z.string().email('Invalid email address'),
})

/**
 * POST /api/auth/forgot-password
 * Request a password reset email
 *
 * Security considerations:
 * - Same response regardless of whether email exists (prevents enumeration),
 *   and the mail is sent after it: a slow or failing mail server must not make
 *   the answer for an existing account late or different
 * - Rate limited per email address to prevent abuse
 * - Tokens are hashed before storage
 * - Old tokens for the same user are invalidated
 */
export async function POST(request: Request) {
  try {
    const body = await request.json()
    const parsed = forgotPasswordSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const email = parsed.data.email.trim()
    // The rate limit counts an address once, however it is spelled
    const normalizedEmail = email.toLowerCase()

    // Check if password reset emails are enabled
    const isEnabled = await isEmailFeatureEnabled('passwordReset')
    if (!isEnabled) {
      // Return same response as success to not reveal configuration
      return NextResponse.json({
        message: 'If an account with that email exists, a password reset link has been sent.',
      })
    }

    // Rate limit by IP to prevent mass enumeration from single source. This comes
    // first so that a client over its own limit cannot use up an address's limit.
    const clientIp = getClientIp(request)
    const ipRateLimit = await consumeRateLimit(clientIp, 'auth/forgot-password')
    if (!ipRateLimit.allowed) {
      return rateLimitExceeded(ipRateLimit)
    }

    // Also rate limit by email to prevent enumeration attacks
    const rateLimit = await consumeRateLimit(normalizedEmail, 'auth/forgot-password')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    // Find user by email (if exists). The address is stored as the user wrote
    // it ("Bob@Example.com"), so it is matched in any case, as a username is
    const user = await db.user.findFirst({
      where: {
        email: equalsIgnoreCase(email),
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
      },
    })

    // Always return success response to prevent email enumeration
    // But only send email if user exists
    if (user?.email) {
      // Delete any existing password reset tokens for this user
      await db.passwordResetToken.deleteMany({
        where: { userId: user.id },
      })

      // Generate new token
      const token = generateToken()
      const tokenHash = hashToken(token)
      const expiresAt = getExpirationDate(TOKEN_EXPIRY.PASSWORD_RESET)

      // Store hashed token
      await db.passwordResetToken.create({
        data: {
          tokenHash,
          userId: user.id,
          expiresAt,
        },
      })

      // Send password reset email
      const appUrl = getAppUrl()
      const resetUrl = `${appUrl}/reset-password?token=${token}`

      const { email: address, name } = user
      afterResponse(async () => {
        try {
          await sendPasswordResetEmail(address, {
            resetUrl,
            userName: name || undefined,
            expiresInMinutes: Math.round(TOKEN_EXPIRY.PASSWORD_RESET / (60 * 1000)),
          })
        } catch (error) {
          logger.error(
            'Failed to send a password reset email',
            error instanceof Error ? error : undefined,
          )
        }
      })
    }

    // Same response regardless of whether email exists
    return NextResponse.json({
      message: 'If an account with that email exists, a password reset link has been sent.',
    })
  } catch (error) {
    return handleApiError(error, 'process forgot password request')
  }
}
