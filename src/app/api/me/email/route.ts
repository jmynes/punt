import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, uniqueConflictToNull } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { DEMO_USER, isDemoMode } from '@/lib/demo/demo-config'
import {
  generateToken,
  getAppUrl,
  getExpirationDate,
  hashToken,
  isEmailFeatureEnabled,
  sendVerificationEmail,
  TOKEN_EXPIRY,
} from '@/lib/email'
import { projectEvents } from '@/lib/events'
import { loggableError } from '@/lib/loggable-error'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'

const updateEmailSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

// PATCH /api/me/email - Update email address (requires password confirmation)
export async function PATCH(request: Request) {
  try {
    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      const body = await request.json()
      const parsed = updateEmailSchema.safeParse(body)

      if (!parsed.success) {
        return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
      }

      return NextResponse.json({
        id: DEMO_USER.id,
        email: parsed.data.email,
        name: DEMO_USER.name,
        avatar: DEMO_USER.avatar,
        isSystemAdmin: DEMO_USER.isSystemAdmin,
        createdAt: DEMO_USER.createdAt,
        updatedAt: new Date(),
      })
    }

    const currentUser = await requireAuth()

    // Rate limiting, per user: the request headers are no identity
    const rateLimit = await consumeRateLimit(currentUser.id, 'me/email')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = updateEmailSchema.safeParse(body)

    if (!parsed.success) {
      // Log detailed errors server-side, return generic error to client
      console.error('Email update validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const { email, password, totpCode, isRecoveryCode } = parsed.data

    // Verify password and 2FA
    const authError = await requireReauth(request, currentUser, {
      password,
      totpCode,
      isRecoveryCode,
    })
    if (authError) return authError

    // Check if email is the same
    const currentUserData = await db.user.findUnique({
      where: { id: currentUser.id },
      select: { email: true },
    })

    if (email === currentUserData?.email) {
      return NextResponse.json({ error: 'Email is the same as current email' }, { status: 400 })
    }

    // Check email uniqueness, in any case. Another account's address only: a
    // user may change the case of their own
    const emailExists = await db.user.findFirst({
      where: { email: equalsIgnoreCase(email), id: { not: currentUser.id } },
      select: { id: true },
    })
    if (emailExists) {
      return NextResponse.json({ error: 'Email already in use' }, { status: 400 })
    }

    // Check if email verification is enabled
    const isVerificationEnabled = await isEmailFeatureEnabled('verification')

    // Update email (clear emailVerified if verification is enabled)
    const updatedUser = await uniqueConflictToNull(
      db.user.update({
        where: { id: currentUser.id },
        data: {
          email,
          emailVerified: isVerificationEnabled ? null : undefined,
        },
        select: {
          id: true,
          email: true,
          name: true,
          avatar: true,
          isSystemAdmin: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    )

    if (!updatedUser) {
      // A concurrent request took the email between the check above and this update
      return NextResponse.json({ error: 'Email already in use' }, { status: 400 })
    }

    // Send verification email if enabled
    if (isVerificationEnabled) {
      // Delete any existing verification tokens
      await db.emailVerificationToken.deleteMany({
        where: { userId: currentUser.id },
      })

      // Generate new verification token
      const token = generateToken()
      const tokenHash = hashToken(token)
      const expiresAt = getExpirationDate(TOKEN_EXPIRY.EMAIL_VERIFICATION)

      await db.emailVerificationToken.create({
        data: {
          tokenHash,
          userId: currentUser.id,
          email,
          expiresAt,
        },
      })

      // Send verification email to new address
      const appUrl = getAppUrl()
      const verifyUrl = `${appUrl}/verify-email?token=${token}`

      sendVerificationEmail(email, {
        verifyUrl,
        email,
        expiresInMinutes: Math.round(TOKEN_EXPIRY.EMAIL_VERIFICATION / (60 * 1000)),
      }).catch((err) => {
        console.error('Failed to send verification email:', loggableError(err))
      })
    }

    // Emit SSE event for email update
    const tabId = request.headers.get('x-tab-id') || undefined
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: currentUser.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(updatedUser)
  } catch (error) {
    return handleApiError(error, 'update email')
  }
}
