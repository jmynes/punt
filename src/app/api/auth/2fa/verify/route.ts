import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, validationError } from '@/lib/api-utils'
import { db } from '@/lib/db'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit, getClientIp } from '@/lib/rate-limit'
import { decryptTotpSecret, isTotpReplay, verifyRecoveryCode, verifyTotpToken } from '@/lib/totp'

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
        totpRecoveryCodes: true,
        totpLastUsedAt: true,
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

    if (isRecoveryCode) {
      // Verify recovery code
      if (!user.totpRecoveryCodes) {
        await rateLimit.refund()
        return NextResponse.json({ error: 'No recovery codes available' }, { status: 400 })
      }

      // Normalize recovery code: uppercase, ensure dash format
      const normalizedCode = code.toUpperCase().trim()

      const matchIndex = await verifyRecoveryCode(normalizedCode, user.totpRecoveryCodes)
      if (matchIndex === -1) {
        return NextResponse.json({ error: 'Invalid recovery code' }, { status: 401 })
      }

      // Don't mark the recovery code as used here - the login form sends the same
      // code to signIn next, and authorize() in auth.ts is the one place that
      // consumes it. Marking it here made that sign-in fail and wasted the code.
      // Rate limit will be cleared by auth.ts on actual signIn
      await rateLimit.refund()
      return NextResponse.json({ verified: true })
    }

    // Verify TOTP code
    const secret = decryptTotpSecret(user.totpSecret)
    const isValid = verifyTotpToken(code, secret)

    if (!isValid) {
      return NextResponse.json({ error: 'Invalid verification code' }, { status: 401 })
    }

    // Replay protection: reject if the same time window was already used
    if (isTotpReplay(user.totpLastUsedAt)) {
      // Don't count replay as failed attempt - it's not a brute force attack
      await rateLimit.refund()
      return NextResponse.json(
        { error: 'This code was already used. Please wait for a new code.' },
        { status: 401 },
      )
    }

    // Don't update totpLastUsedAt here - let the signIn callback handle it
    // This endpoint is just for pre-validation to get proper error messages
    // Rate limit will be cleared by auth.ts on actual signIn
    await rateLimit.refund()
    return NextResponse.json({ verified: true })
  } catch (error) {
    return handleApiError(error, 'verify 2FA login')
  }
}
