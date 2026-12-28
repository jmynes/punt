import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { db } from '@/lib/db'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit, getClientIp } from '@/lib/rate-limit'
import { checkSecondFactor } from '@/lib/second-factor'

const verifySchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  code: z.string().min(1, 'Verification code is required'),
  isRecoveryCode: z.boolean().optional().default(false),
})

/**
 * POST /api/auth/2fa/verify - Verify TOTP code during login
 * This is called after the initial password verification when the user has 2FA enabled.
 * Re-verifies credentials + TOTP or recovery code so the login form can show a
 * proper error message before it calls signIn with the same code.
 *
 * This is a pre-check only: it changes nothing on the account. A recovery code
 * is marked used, and the TOTP replay marker set, by authorize() in auth.ts.
 *
 * Rate limiting strategy:
 * - Only counts failed attempts (wrong password, invalid code): each attempt takes
 *   a slot before anything is verified, and every outcome that is not a failed
 *   guess gives it back with refund()
 * - Invalid usernames: IP-based (prevents enumeration from single source)
 * - Valid usernames: username-based (protects specific accounts, can't be bypassed by VPN)
 * - authorize() in auth.ts counts failed codes on the same counter, so skipping
 *   this route gives no extra guesses
 * - Rate limit cleared on successful login (in auth.ts)
 */
export async function POST(request: Request) {
  try {
    const body = await request.json()
    const parsed = verifySchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { username, password, code, isRecoveryCode } = parsed.data

    // Normalize username to NFC
    const normalizedUsername = username.normalize('NFC')

    // First check if user exists to determine rate limiting strategy
    const user = await db.user.findFirst({
      where: { username: { equals: normalizedUsername, mode: 'insensitive' } },
      select: {
        id: true,
        username: true,
        passwordHash: true,
        isActive: true,
        totpEnabled: true,
        totpSecret: true,
      },
    })

    // Rate limit by username if user exists, otherwise by IP
    // This prevents username enumeration while still protecting valid accounts
    const rateLimitIdentifier = user ? user.username : getClientIp(request)
    const rateLimit = await consumeRateLimit(rateLimitIdentifier, 'auth/2fa', {
      countOnly: 'failures',
    })
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    if (!user?.passwordHash || !user.isActive) {
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    const isValidPassword = await verifyPassword(password, user.passwordHash)
    if (!isValidPassword) {
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    if (!user.totpEnabled || !user.totpSecret) {
      await rateLimit.refund()
      return NextResponse.json({ error: '2FA is not enabled for this account' }, { status: 400 })
    }

    // Look only: the login form sends the same code to signIn next, and
    // authorize() in auth.ts is the one place that uses it up. Consuming a
    // recovery code here made that sign-in fail and wasted the code.
    const secondFactor = await checkSecondFactor(
      user.id,
      // Normalize recovery code: uppercase, ensure dash format
      isRecoveryCode ? code.toUpperCase().trim() : code,
      isRecoveryCode ? 'recovery' : 'totp',
    )

    if (secondFactor.ok) {
      // Rate limit will be cleared by auth.ts on actual signIn
      await rateLimit.refund()
      return NextResponse.json({ verified: true })
    }

    switch (secondFactor.reason) {
      case 'not-enabled':
        await rateLimit.refund()
        return NextResponse.json({ error: '2FA is not enabled for this account' }, { status: 400 })
      case 'no-recovery-codes':
        await rateLimit.refund()
        return NextResponse.json({ error: 'No recovery codes available' }, { status: 400 })
      case 'replayed':
        // Don't count replay as failed attempt - it's not a brute force attack
        await rateLimit.refund()
        return NextResponse.json(
          { error: 'This code was already used. Please wait for a new code.' },
          { status: 401 },
        )
      default:
        // A wrong code, or one that is not even six digits: counted (not refunded)
        return NextResponse.json(
          { error: isRecoveryCode ? 'Invalid recovery code' : 'Invalid verification code' },
          { status: 401 },
        )
    }
  } catch (error) {
    return handleApiError(error, 'verify 2FA login')
  }
}
