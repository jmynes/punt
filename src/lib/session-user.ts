/**
 * The one database read of the jwt callback (auth.ts): the user a session
 * token names, and whether that session has signed out.
 *
 * Both are needed on every authenticated request, so they are one query: the
 * user row, with an index lookup for the session's revocation record
 * (`session-revocation.ts`) beside it. Prisma cannot express that as one
 * query (the record is not a relation of the user), hence the SQL.
 *
 * IMPORTANT: server-side only.
 */

import { db } from '@/lib/db'
import { REVOKED_SESSION_ENDPOINT, revokedSessionIdentifier } from '@/lib/session-revocation'

/** What the jwt callback needs of the user. */
export interface SessionUser {
  id: string
  username: string
  email: string | null
  name: string
  avatar: string | null
  avatarColor: string | null
  isSystemAdmin: boolean
  isActive: boolean
  passwordChangedAt: Date | null
}

/**
 * @param userId - The `id` claim of the token
 * @param signedInAt - Its `signedInAt` claim; null for a token from before
 *   that claim existed, which names no session and so is never revoked
 * @returns the user (null when there is none) and whether this session of
 *   theirs has signed out
 */
export async function loadSessionUser(
  userId: string,
  signedInAt: number | null,
): Promise<{ user: SessionUser | null; revoked: boolean }> {
  // An identifier no record has, when the token names no session
  const identifier = signedInAt === null ? '' : revokedSessionIdentifier(userId, signedInAt)
  const rows = await db.$queryRaw<Array<SessionUser & { revoked: boolean }>>`
    SELECT u."id", u."username", u."email", u."name", u."avatar", u."avatarColor",
           u."isSystemAdmin", u."isActive", u."passwordChangedAt",
           EXISTS (
             SELECT 1 FROM "RateLimit" r
             WHERE r."identifier" = ${identifier} AND r."endpoint" = ${REVOKED_SESSION_ENDPOINT}
           ) AS "revoked"
    FROM "User" u
    WHERE u."id" = ${userId}`
  const row = rows[0]
  if (!row) return { user: null, revoked: false }
  const { revoked, ...user } = row
  return { user, revoked }
}
