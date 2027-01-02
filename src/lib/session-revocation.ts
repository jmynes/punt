/**
 * Sessions that signed out.
 *
 * A session is a signed cookie (JWT); the server keeps no list of them.
 * Signing out deletes the cookie in the browser that signs out, which says
 * nothing to the server: a copy of the cookie made earlier would go on working
 * until it expires. So signing out also records the session here, and the jwt
 * callback in auth.ts, which every authenticated request and every re-issue of
 * the cookie passes through, rejects a session that is recorded
 * (`loadSessionUser` in session-user.ts reads the record together with the
 * user, in the one query that callback already made).
 *
 * A session is named by its user and the moment it signed in (`signedInAt`,
 * the claim a re-auth grant is bound to as well: see getSessionBinding in
 * auth-helpers.ts). Revoking one session leaves the user's other sessions
 * alone, and the re-auth grants of the revoked session end with it, because a
 * grant is only looked at for a request whose session was accepted.
 *
 * How long a record is kept: a cookie is valid for SESSION_MAX_AGE_SECONDS
 * from when it was issued, and after the sign-out no new one is issued for
 * the session (issuing goes through the jwt callback). So once that time has
 * passed since the sign-out, every copy has expired and the record can go.
 *
 * The records live in the `RateLimit` table, like the used undo tokens
 * (`undo-token-store.ts`): short-lived rows under a unique (identifier,
 * endpoint) pair, swept by `cleanupExpiredRateLimits`, with `windowStart`
 * holding the time the record expires. No table of its own, so nothing to
 * migrate.
 *
 * IMPORTANT: server-side only.
 */

import { db } from '@/lib/db'
import { SESSION_MAX_AGE_SECONDS } from '@/lib/session-lifetime'

export { SESSION_MAX_AGE_SECONDS }

/** The `endpoint` value of the rows that record revoked sessions. */
export const REVOKED_SESSION_ENDPOINT = 'session/revoked'

/**
 * The row's `identifier`. The prefix keeps it apart from the identifiers rate
 * limits use (user ids, usernames, addresses), which are deleted by name when
 * an account's limits are reset.
 */
export function revokedSessionIdentifier(userId: string, signedInAt: number): string {
  return `session:${userId}:${signedInAt}`
}

/** The claims of a session token that name the session. */
export interface SessionIdentity {
  userId: string
  /** Epoch ms of the sign-in (the `signedInAt` claim) */
  signedInAt: number
}

/**
 * The session a decoded token belongs to, or null when the token names none.
 *
 * A token names none when it was issued before the `signedInAt` claim existed.
 * Signing out of such a session clears its cookie but records nothing, and a
 * copy of it stays valid until it expires. That is left as it is: the tokens
 * run out within `SESSION_MAX_AGE_SECONDS` (30 days) of the update that added
 * the claim, and refusing them would sign everybody out once. A password
 * change ends them like any other session.
 */
export function sessionIdentityOf(
  token: Record<string, unknown> | null | undefined,
): SessionIdentity | null {
  if (!token || typeof token.id !== 'string' || typeof token.signedInAt !== 'number') return null
  return { userId: token.id, signedInAt: token.signedInAt }
}

/**
 * Record a session as signed out. From now on the jwt callback rejects it.
 * Recording it again moves the expiry along, nothing else.
 */
export async function revokeSession({ userId, signedInAt }: SessionIdentity): Promise<void> {
  const identifier = revokedSessionIdentifier(userId, signedInAt)
  const expires = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000)
  await db.rateLimit.upsert({
    where: { identifier_endpoint: { identifier, endpoint: REVOKED_SESSION_ENDPOINT } },
    create: { identifier, endpoint: REVOKED_SESSION_ENDPOINT, count: 1, windowStart: expires },
    update: { windowStart: expires },
  })
}
