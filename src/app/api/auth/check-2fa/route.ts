import { NextResponse } from 'next/server'
import { z } from 'zod'
import { rateLimitExceeded } from '@/lib/api-utils'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit, getClientIp } from '@/lib/rate-limit'

const checkSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
})

/**
 * POST /api/auth/check-2fa - Check if user has 2FA enabled
 * Also validates credentials so we don't reveal 2FA status to unauthenticated users.
 * Returns { requires2FA: boolean } after verifying credentials.
 *
 * Rate limiting strategy:
 * - Only counts failed attempts (invalid credentials): each attempt takes a slot
 *   before the password is checked, and a successful one gives it back
 * - Invalid usernames: IP-based (prevents enumeration from single source)
 * - Valid usernames: username-based (protects specific accounts, can't be bypassed by VPN)
 */
export async function POST(request: Request) {
  try {
    const body = await request.json()
    const parsed = checkSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    const { username, password } = parsed.data
    const normalizedUsername = username.normalize('NFC')

    // First check if user exists to determine rate limiting strategy
    const user = await db.user.findFirst({
      where: { username: equalsIgnoreCase(normalizedUsername) },
      select: {
        username: true,
        passwordHash: true,
        isActive: true,
        totpEnabled: true,
      },
    })

    // Rate limit by username if user exists, otherwise by IP
    // This prevents username enumeration while still protecting valid accounts
    const rateLimitIdentifier = user ? user.username : getClientIp(request)
    const rateLimit = await consumeRateLimit(rateLimitIdentifier, 'auth/login', {
      countOnly: 'failures',
    })
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    if (!user?.passwordHash || !user.isActive) {
      // Failed attempt for invalid/inactive user: counted (the slot is not refunded)
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    const isValidPassword = await verifyPassword(password, user.passwordHash)
    if (!isValidPassword) {
      // Failed attempt for wrong password: counted (the slot is not refunded)
      return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
    }

    // Success - not counted. Earlier failures are cleared on actual login success
    await rateLimit.refund()
    return NextResponse.json({ requires2FA: user.totpEnabled })
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
