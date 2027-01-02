/**
 * Re-authentication: asking a signed-in user to prove who they are again
 * before a sensitive action (PUNT-456).
 *
 * Every route that needs this calls `requireReauth()`. It accepts one of two
 * things and nothing else:
 *
 * 1. Fresh credentials in the request: the password and, for an account with
 *    two-factor authentication, a code that is used up by the check.
 * 2. Where the route allows it, a grant: proof that this user confirmed their
 *    credentials in this session a few minutes ago (`POST /api/me/reauth`).
 *    It exists for actions that come in batches (bulk changes on the admin
 *    Users page, undo and redo), where a password per request would mean
 *    keeping it in the browser and a one-time code could not cover the batch.
 *
 * Nothing the client sends can waive the check: there is no flag for it.
 *
 * A grant is a signed cookie, not a server-side record, so it works across any
 * number of server instances and needs no table. It names the user, the
 * session it was issued to, its purpose and its expiry, and is HMAC-signed
 * with a key derived from AUTH_SECRET.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { rateLimitExceeded } from '@/lib/api-utils'
import { getSessionBinding } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { verifyPassword } from '@/lib/password'
import { consumeRateLimit } from '@/lib/rate-limit'
import { reauthSecondFactorError, verifyAndConsumeSecondFactor } from '@/lib/second-factor'

/**
 * What a grant can stand in for. A grant is only good for the purpose it was
 * issued for, and only at the routes that name that purpose:
 *
 * - `admin-users`: enabling/disabling users and making/removing system admins
 *   (PATCH /api/admin/users/[username] with `isActive` or `isSystemAdmin`).
 * - `2fa-setup`: switching two-factor authentication on, which takes two
 *   requests (POST /api/me/2fa/setup issues the secret, POST /api/me/2fa/verify
 *   confirms it with a code from the authenticator). One confirmation covers
 *   both. Switching it on moves passwordChangedAt, which ends the grant.
 */
export const REAUTH_PURPOSES = ['admin-users', '2fa-setup'] as const
export type ReauthPurpose = (typeof REAUTH_PURPOSES)[number]

const DEFAULT_GRANT_TTL_SECONDS = 5 * 60
const MAX_GRANT_TTL_SECONDS = 15 * 60
/** How far ahead of this server's clock the issuing server's clock may be. */
const CLOCK_SKEW_MS = 60 * 1000
const GRANT_VERSION = 'v1'

/**
 * Lifetime of a grant in seconds, from REAUTH_GRANT_TTL_SECONDS. Anything that
 * is not a whole number of at least 1 means the default (5 minutes), and the
 * value is capped at 15 minutes so that a typo cannot make grants permanent.
 */
export function parseGrantTtlSeconds(value: string | undefined): number {
  if (!value) return DEFAULT_GRANT_TTL_SECONDS
  const seconds = Number(value)
  if (!Number.isInteger(seconds) || seconds < 1) return DEFAULT_GRANT_TTL_SECONDS
  return Math.min(seconds, MAX_GRANT_TTL_SECONDS)
}

/**
 * How long a grant is valid, counted from the confirmation (it is not extended
 * by use). Read once, when the server starts.
 */
export const REAUTH_GRANT_TTL_MS = parseGrantTtlSeconds(process.env.REAUTH_GRANT_TTL_SECONDS) * 1000

export interface ReauthGrantClaims {
  /** The user the grant was issued to */
  uid: string
  /** The session it was issued to (see getSessionBinding) */
  sid: string
  purpose: ReauthPurpose
  /**
   * The user's passwordChangedAt (epoch ms, 0 for "never") when the
   * credentials were checked. The grant is void once that differs.
   */
  pca: number
  /** Issued at, epoch ms */
  iat: number
  /** Expires at, epoch ms */
  exp: number
}

/** The name of the cookie that carries the grant for a purpose. */
export function reauthGrantCookieName(purpose: ReauthPurpose): string {
  return `punt.reauth.${purpose}`
}

/**
 * The signing key: derived from AUTH_SECRET for this one use, so a grant can
 * never be confused with anything else the secret protects.
 */
function grantKey(): Buffer | null {
  const secret = process.env.AUTH_SECRET
  if (!secret) return null
  return createHmac('sha256', secret).update('punt/reauth-grant/v1').digest()
}

function sign(signedPart: string, key: Buffer): Buffer {
  return createHmac('sha256', key).update(signedPart).digest()
}

/** Serialise and sign a grant. Throws when AUTH_SECRET is not set. */
export function encodeReauthGrant(claims: ReauthGrantClaims): string {
  const key = grantKey()
  if (!key) {
    throw new Error('AUTH_SECRET environment variable is required to issue a re-auth grant')
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  const signedPart = `${GRANT_VERSION}.${payload}`
  return `${signedPart}.${sign(signedPart, key).toString('base64url')}`
}

function isPurpose(value: unknown): value is ReauthPurpose {
  return REAUTH_PURPOSES.includes(value as ReauthPurpose)
}

/**
 * The claims of a grant whose signature is intact, or null. This says nothing
 * yet about whether the grant applies to a request: see `hasValidGrant`.
 */
export function decodeReauthGrant(token: string): ReauthGrantClaims | null {
  const key = grantKey()
  if (!key) return null

  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== GRANT_VERSION) return null
  const [version, payload, signature] = parts

  const expected = sign(`${version}.${payload}`, key)
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null

  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (typeof claims !== 'object' || claims === null) return null
  const { uid, sid, purpose, pca, iat, exp } = claims as Record<string, unknown>
  if (
    typeof uid !== 'string' ||
    typeof sid !== 'string' ||
    !isPurpose(purpose) ||
    typeof pca !== 'number' ||
    typeof iat !== 'number' ||
    typeof exp !== 'number'
  ) {
    return null
  }
  return { uid, sid, purpose, pca, iat, exp }
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator === -1) continue
    if (part.slice(0, separator).trim() === name) {
      return part.slice(separator + 1).trim()
    }
  }
  return null
}

/**
 * Whether the request carries a grant that applies to it. All of these must
 * hold: the signature is intact, it has not expired, it was issued for this
 * purpose, to this user, in the very session the request is authenticated
 * with, and the user's password has not been changed or reset since.
 */
async function hasValidGrant(
  request: Request,
  userId: string,
  purpose: ReauthPurpose,
): Promise<boolean> {
  const token = readCookie(request, reauthGrantCookieName(purpose))
  if (!token) return false

  const claims = decodeReauthGrant(token)
  if (!claims) return false
  if (claims.purpose !== purpose || claims.uid !== userId) return false

  const now = Date.now()
  if (claims.exp <= now || claims.iat > now + CLOCK_SKEW_MS) return false
  // No grant is ever issued for longer than this, whatever it claims
  if (claims.exp - claims.iat > MAX_GRANT_TTL_SECONDS * 1000) return false

  // Bound to the session: another session of the same user (or a request
  // authenticated with an API key, which has no session) cannot use it
  const binding = await getSessionBinding()
  if (!binding || binding.userId !== userId || binding.sessionId !== claims.sid) return false

  const user = await db.user.findUnique({
    where: { id: userId },
    select: { passwordChangedAt: true },
  })
  if (!user) return false
  return (user.passwordChangedAt?.getTime() ?? 0) === claims.pca
}

/** What a route read from the request body. Unvalidated: any JSON value. */
export interface ReauthCredentials {
  password?: unknown
  totpCode?: unknown
  isRecoveryCode?: unknown
}

type CredentialCheck =
  { ok: true; passwordChangedAt: number } | { ok: false; response: NextResponse }

function refused(body: Record<string, unknown>, status: number): CredentialCheck {
  return { ok: false, response: NextResponse.json(body, { status }) }
}

/**
 * Check a password and, for an account with two-factor authentication, a
 * code. The code is used up: one code confirms one request.
 *
 * Guesses are limited per user (not per client, so changing request headers
 * buys nothing), from one budget shared by every route that calls this. A slot
 * is taken before anything is checked and given back unless the attempt was a
 * wrong password or a wrong code, so a confirmation that succeeds costs
 * nothing.
 */
async function checkCredentials(
  userId: string,
  credentials: ReauthCredentials,
  secondFactor: boolean,
): Promise<CredentialCheck> {
  const { password, totpCode } = credentials
  if (typeof password !== 'string' || password.length === 0) {
    return refused(
      { error: 'Password is required to confirm this action', reauthRequired: true },
      400,
    )
  }

  const limit = await consumeRateLimit(userId, 'auth/reauth', { countOnly: 'failures' })
  if (!limit.allowed) {
    return { ok: false, response: rateLimitExceeded(limit) }
  }

  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      passwordChangedAt: true,
      totpEnabled: true,
      totpSecret: true,
    },
  })

  if (!user?.passwordHash) {
    // Nothing to guess at
    await limit.refund()
    return refused({ error: 'Invalid credentials' }, 401)
  }

  if (!(await verifyPassword(password, user.passwordHash))) {
    return refused({ error: 'Invalid password' }, 401)
  }

  if (secondFactor && user.totpEnabled && user.totpSecret) {
    if (typeof totpCode !== 'string' || totpCode.length === 0) {
      // The password is right and no code was tried: not a failed guess
      await limit.refund()
      return refused({ error: '2FA code required', requires2fa: true }, 401)
    }

    // Verifying a code and using it up is one atomic step, shared with sign-in
    // (see second-factor.ts). Recovery codes are normalised as sign-in does.
    const useRecoveryCode = credentials.isRecoveryCode === true
    const result = await verifyAndConsumeSecondFactor(
      userId,
      useRecoveryCode ? totpCode.toUpperCase().trim() : totpCode,
      useRecoveryCode ? 'recovery' : 'totp',
    )
    if (!result.ok) {
      if (result.reason !== 'invalid' && result.reason !== 'malformed') {
        // A right code presented again, or no codes to guess at
        await limit.refund()
      }
      return { ok: false, response: reauthSecondFactorError(result) }
    }
  }

  await limit.refund()
  return { ok: true, passwordChangedAt: user.passwordChangedAt?.getTime() ?? 0 }
}

export interface RequireReauthOptions {
  /**
   * Accept a grant for this purpose in place of credentials. Only for routes
   * whose action that purpose covers; leave it out everywhere else.
   */
  grant?: ReauthPurpose
  /**
   * `false` checks the password only, even for an account with two-factor
   * authentication. For POST /api/auth/verify-credentials, which authorises
   * nothing by itself. Defaults to true.
   */
  secondFactor?: boolean
}

/**
 * Require that the user has just proven who they are. Returns null when they
 * have, and otherwise the response to send:
 *
 * - 400 `{ reauthRequired: true }`: no password in the request (and no valid grant)
 * - 401: wrong password, or a missing (`requires2fa: true`), wrong or used code
 * - 429: too many failed attempts by this user
 *
 * @param request - The incoming request (the grant travels in its cookies)
 * @param user - The authenticated user, from requireAuth() or requireSystemAdmin()
 * @param credentials - What the request body gave: the route passes its own
 *   field for the password (`password`, `confirmPassword`, `currentPassword`)
 * @param options - See RequireReauthOptions
 */
export async function requireReauth(
  request: Request,
  user: { id: string },
  credentials: ReauthCredentials,
  options: RequireReauthOptions = {},
): Promise<NextResponse | null> {
  // Demo mode has no accounts and no passwords; its routes persist nothing
  if (isDemoMode()) return null

  // Credentials in the request are always checked. A grant is only looked at
  // when the request brings no password.
  const hasPassword = typeof credentials.password === 'string' && credentials.password.length > 0
  if (!hasPassword && options.grant && (await hasValidGrant(request, user.id, options.grant))) {
    return null
  }

  const check = await checkCredentials(user.id, credentials, options.secondFactor ?? true)
  return check.ok ? null : check.response
}

function isSecureRequest(request: Request): boolean {
  if (request.url.startsWith('https://')) return true
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0].trim()
  if (forwardedProto === 'https') return true
  // Not `configuredOrigin()`: this follows what Auth.js reads to decide the same
  // for the session cookie. An https NEXT_PUBLIC_APP_URL says nothing about this
  // request, and a Secure cookie sent over http would be dropped.
  return (process.env.AUTH_URL ?? process.env.NEXTAUTH_URL ?? '').startsWith('https://')
}

/**
 * Check the credentials and, when they are right, answer with a grant for
 * `purpose` in an HTTP-only, SameSite=Strict cookie. Used by
 * POST /api/me/reauth only.
 *
 * A grant needs a browser session to be bound to: a request authenticated
 * with an API key alone gets none, and neither does a session that signed in
 * before sessions recorded when they did.
 */
export async function issueReauthGrant(
  request: Request,
  user: { id: string },
  credentials: ReauthCredentials,
  purpose: ReauthPurpose,
): Promise<NextResponse> {
  const binding = await getSessionBinding()
  if (!binding || binding.userId !== user.id) {
    return NextResponse.json(
      {
        error:
          'This confirmation needs a browser session. If you are signed in, sign out and sign in again.',
      },
      { status: 400 },
    )
  }

  const check = await checkCredentials(user.id, credentials, true)
  if (!check.ok) return check.response

  const issuedAt = Date.now()
  const expiresAt = issuedAt + REAUTH_GRANT_TTL_MS
  const token = encodeReauthGrant({
    uid: user.id,
    sid: binding.sessionId,
    purpose,
    pca: check.passwordChangedAt,
    iat: issuedAt,
    exp: expiresAt,
  })

  const response = NextResponse.json({
    success: true,
    purpose,
    expiresAt: new Date(expiresAt).toISOString(),
  })
  response.cookies.set(reauthGrantCookieName(purpose), token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: isSecureRequest(request),
    path: '/',
    maxAge: Math.ceil(REAUTH_GRANT_TTL_MS / 1000),
  })
  return response
}

/**
 * Set-Cookie values that remove every grant from the browser. Sent when the
 * user signs out. (A grant is bound to its session, so one that stayed behind
 * would be useless to the next session anyway.)
 */
export function expiredReauthGrantCookies(): string[] {
  return REAUTH_PURPOSES.map(
    (purpose) =>
      `${reauthGrantCookieName(purpose)}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict`,
  )
}
