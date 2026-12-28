import { AsyncLocalStorage } from 'node:async_hooks'
import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'

/**
 * Signing out every session of a user except the one that asked for it.
 *
 * Sessions are JWT cookies; there is no list of them to delete from. A token
 * is valid while it matches the user's `passwordChangedAt` (see the jwt
 * callback in auth.ts), so moving that timestamp signs out every session, the
 * acting one included. That is right for a password change. Switching
 * two-factor authentication on or off must end the OTHER sessions (one of them
 * may be an intruder's, signed in with the password alone) and keep the one
 * the user is working in.
 *
 * So the route moves the timestamp (`updateUserAndEndOtherSessions`) and then
 * has its own cookie re-issued (`renewCurrentSession` in auth.ts). The jwt
 * callback accepts the stale token of that one request because a renewal is in
 * scope, and only then:
 *
 * - The scope is an AsyncLocalStorage store. It exists only inside the call
 *   the route makes, on the server, in this process. Nothing in a request (a
 *   header, a cookie, the body of POST /api/auth/session) can create one, so a
 *   client cannot renew a session, its own or anybody else's.
 * - It is used at most once, and it names the user and the exact change: the
 *   token must have been valid immediately before the change (`from`), and the
 *   change must still be the latest (`to`). A session that was already signed
 *   out, or a password change that lands in between, gets nothing.
 */
export interface SessionRenewal {
  userId: string
  /** The user's passwordChangedAt before the change, in epoch ms. 0 for "never set". */
  from: number
  /** The passwordChangedAt the change set, in epoch ms. Always later than `from`. */
  to: number
}

interface RenewalScope {
  renewal: SessionRenewal
  spent: boolean
}

const renewalScope = new AsyncLocalStorage<RenewalScope>()

/**
 * A decoded session token. The claims that decide whether it is still valid
 * are `id`, `signedInAt` and `passwordChangedAt` (all set in auth.ts).
 */
export type SessionClaims = Record<string, unknown>

/**
 * Whether a token is valid for a user whose passwordChangedAt is the given
 * value (epoch ms, 0 for "never set").
 *
 * - A session that signed in before passwordChangedAt is not. That timestamp
 *   is moved by a password change, a password reset, an admin 2FA reset, and
 *   by switching two-factor authentication on or off. Tokens issued before the
 *   `signedInAt` claim existed cannot show when they signed in, so for a user
 *   with a passwordChangedAt they are not valid either.
 * - A token that records which passwordChangedAt its sign-in was verified
 *   against is valid only while that is still the user's value. This catches a
 *   change that landed while the sign-in was in progress, which the comparison
 *   above cannot see. Tokens from before this claim existed do not carry it
 *   and are judged by the comparison above alone.
 */
export function isSessionCurrent(token: SessionClaims, passwordChangedAt: number): boolean {
  if (passwordChangedAt > 0) {
    const signedInAt = typeof token.signedInAt === 'number' ? token.signedInAt : null
    if (signedInAt === null || passwordChangedAt > signedInAt) {
      return false
    }
  }
  if (
    typeof token.passwordChangedAt === 'number' &&
    token.passwordChangedAt !== passwordChangedAt
  ) {
    return false
  }
  return true
}

/**
 * Run `task` with a renewal in scope: one stale token of that user, presented
 * to the jwt callback inside `task`, is re-issued instead of invalidated.
 * Server-side only; see `renewCurrentSession` in auth.ts for the one caller.
 */
export function withSessionRenewal<T>(renewal: SessionRenewal, task: () => Promise<T>): Promise<T> {
  return renewalScope.run({ renewal, spent: false }, task)
}

/**
 * For the jwt callback: the renewal that applies to this stale token, or null.
 * `passwordChangedAt` is the user's current value. Asking uses the renewal up,
 * whatever the answer.
 */
export function takeSessionRenewal(
  token: SessionClaims,
  passwordChangedAt: number,
): SessionRenewal | null {
  const scope = renewalScope.getStore()
  if (!scope || scope.spent) {
    return null
  }
  scope.spent = true

  const { renewal } = scope
  const applies =
    renewal.userId === token.id &&
    // The change being renewed for is still the latest one...
    renewal.to === passwordChangedAt &&
    // ...and the session was valid right up to it
    isSessionCurrent(token, renewal.from)
  return applies ? renewal : null
}

/**
 * Update a user and sign out every session they have, in one transaction, by
 * moving `passwordChangedAt`. Returns the renewal to hand to
 * `renewCurrentSession()` if the acting session is to survive.
 *
 * The row is locked first, so `from` is exactly the value this change
 * replaces: a password change that commits just before it is not skipped over.
 */
export async function updateUserAndEndOtherSessions(
  userId: string,
  data: Omit<Prisma.UserUpdateInput, 'passwordChangedAt'>,
): Promise<SessionRenewal> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${userId} FOR UPDATE`
    const before = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: { passwordChangedAt: true },
    })
    const from = before.passwordChangedAt?.getTime() ?? 0
    // Strictly later than the value it replaces, even within one millisecond:
    // tokens are matched against this value, so it must be a new one
    const to = Math.max(Date.now(), from + 1)
    await tx.user.update({
      where: { id: userId },
      data: { ...data, passwordChangedAt: new Date(to) },
    })
    return { userId, from, to }
  })
}
