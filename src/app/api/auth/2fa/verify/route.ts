import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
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
 * Rate limiting strategy (the same two counters, taken the same way, as
 * authorize() in auth.ts; /api/auth/check-2fa shares the first):
 * - A wrong password is a failed password attempt: `auth/login`. Counting it as
 *   a failed code attempt gave five password guesses on top of the login limit.
 * - A wrong code, sent with the right password, is a failed code attempt: `auth/2fa`
 * - Only failures count: each check takes a slot before anything is verified,
 *   and every outcome that is not a failed guess gives it back with refund().
 *   So the login form's own sequence (password pre-check, this, sign-in) leaves
 *   nothing behind, and a failure is counted once, where it happens.
 * - Invalid usernames: IP-based (prevents enumeration from single source)
 * - Valid usernames: username-based (protects specific accounts, can't be bypassed by VPN)
 * - Both limits are cleared on successful login (in auth.ts)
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
      where: { username: equalsIgnoreCase(normalizedUsername) },
      select: {
        id: true,
        username: true,
        passwordHash: true,
        isActive: true,
        totpEnabled: true,
        totpSecret: true,
      },
    })

    // The password comes first, on the login limit: by username if the user
    // exists, otherwise by IP. This prevents username enumeration while still
    // protecting valid accounts.
    const loginLimit = await consumeRateLimit(
      user ? user.username : getClientIp(request),
      'auth/login',
      { countOnly: 'failures' },
    )
    if (!loginLimit.allowed) {
      return rateLimitExceeded(loginLimit)
    }

    if (!user?.passwordHash || !user.isActive) {
      // Counted as a failed password attempt (the slot is not refunded)
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    const isValidPassword = await verifyPassword(password, user.passwordHash)
    if (!isValidPassword) {
      // Counted as a failed password attempt (the slot is not refunded)
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    // The password is right: not a failed password attempt
    await loginLimit.refund()

    if (!user.totpEnabled || !user.totpSecret) {
      return NextResponse.json({ error: '2FA is not enabled for this account' }, { status: 400 })
    }

    // Now the code, on the code limit
    const rateLimit = await consumeRateLimit(user.username, 'auth/2fa', {
      countOnly: 'failures',
    })
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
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
