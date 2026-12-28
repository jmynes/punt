import { NextResponse } from 'next/server'
import { z } from 'zod'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import {
  generateToken,
  getAppUrl,
  getExpirationDate,
  hashToken,
  isEmailFeatureEnabled,
  sendVerificationEmail,
  TOKEN_EXPIRY,
} from '@/lib/email'
import { hashPassword, validatePasswordStrength } from '@/lib/password'
import { consumeRateLimit, getClientIp } from '@/lib/rate-limit'

const registerSchema = z.object({
  username: z
    .string()
    .transform((s) => s.normalize('NFC')) // Normalize Unicode to prevent lookalike character attacks
    .pipe(
      z
        .string()
        .min(3, 'Username must be at least 3 characters')
        .max(30, 'Username must be at most 30 characters')
        .regex(
          /^[a-zA-Z0-9_-]+$/,
          'Username can only contain letters, numbers, underscores, and hyphens',
        ),
    ),
  name: z.string().min(1, 'Name is required'),
  email: z.string().email('Invalid email address').optional().or(z.literal('')),
  password: z.string().min(1, 'Password is required'),
})

export async function POST(request: Request) {
  try {
    // Rate limiting
    const ip = getClientIp(request)
    const rateLimit = await consumeRateLimit(ip, 'auth/register')
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: 'Too many registration attempts. Please try again later.' },
        {
          status: 429,
          headers: {
            'X-RateLimit-Remaining': String(rateLimit.remaining),
            'X-RateLimit-Reset': rateLimit.resetAt.toISOString(),
          },
        },
      )
    }

    const body = await request.json()
    const parsed = registerSchema.safeParse(body)

    if (!parsed.success) {
      console.error('Registration validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const { username, name, email, password } = parsed.data

    // Check if username already exists (case-insensitive)
    const existingUsername = await db.user.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
    })

    if (existingUsername) {
      return NextResponse.json({ error: 'This username is already taken' }, { status: 400 })
    }

    // Check if email already exists (if provided), in any case
    if (email) {
      const existingEmail = await db.user.findFirst({
        where: { email: equalsIgnoreCase(email) },
        select: { id: true },
      })

      if (existingEmail) {
        return NextResponse.json(
          { error: 'An account with this email already exists' },
          { status: 400 },
        )
      }
    }

    // Validate password strength
    const passwordValidation = validatePasswordStrength(password)
    if (!passwordValidation.valid) {
      return NextResponse.json(
        { error: 'Password does not meet requirements', details: passwordValidation.errors },
        { status: 400 },
      )
    }

    // Hash password and create user
    const passwordHash = await hashPassword(password)

    try {
      const user = await db.user.create({
        data: {
          username,
          name,
          email: email || null,
          passwordHash,
          isActive: true,
          isSystemAdmin: false,
        },
        select: {
          id: true,
          username: true,
          name: true,
          email: true,
        },
      })

      // Send verification email if enabled and email provided
      if (email) {
        const isVerificationEnabled = await isEmailFeatureEnabled('verification')
        if (isVerificationEnabled) {
          // Generate verification token
          const token = generateToken()
          const tokenHash = hashToken(token)
          const expiresAt = getExpirationDate(TOKEN_EXPIRY.EMAIL_VERIFICATION)

          await db.emailVerificationToken.create({
            data: {
              tokenHash,
              userId: user.id,
              email,
              expiresAt,
            },
          })

          // Send verification email (don't wait, don't fail registration)
          const appUrl = getAppUrl()
          const verifyUrl = `${appUrl}/verify-email?token=${token}`

          sendVerificationEmail(email, {
            verifyUrl,
            userName: name,
            email,
            expiresInMinutes: Math.round(TOKEN_EXPIRY.EMAIL_VERIFICATION / (60 * 1000)),
          }).catch((err) => {
            console.error('Failed to send verification email:', err)
          })
        }
      }

      return NextResponse.json({
        success: true,
        message: 'Account created successfully',
        user,
      })
    } catch (dbError) {
      // Handle Prisma unique constraint violation (race condition on duplicate username/email)
      if (dbError && typeof dbError === 'object' && 'code' in dbError && dbError.code === 'P2002') {
        return NextResponse.json(
          { error: 'This username or email is already taken' },
          { status: 400 },
        )
      }
      throw dbError
    }
  } catch (error) {
    console.error('Registration error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
