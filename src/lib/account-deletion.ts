import { NextResponse } from 'next/server'
import { isRecordNotFoundError, recordNotFoundResponse } from '@/lib/api-utils'
import { db } from '@/lib/db'

/**
 * Why a user could not be deleted. Nothing has been deleted when one of these
 * is returned.
 */
export type AccountDeletionRefusal =
  /** There is no such user. */
  | 'not-found'
  /**
   * The user was there when this deletion looked them up and was deleted by
   * another request before it could (the same request sent twice).
   */
  | 'gone'
  /** The user is the only active system administrator. */
  | 'last-admin'
  /**
   * A row somewhere still refers to the user through a foreign key that neither
   * cascades nor sets null. Every relation in the schema has such a rule, so
   * this means the database is behind the schema (`pnpm db:push` not run).
   */
  | 'still-referenced'

export type AccountDeletionResult =
  { deleted: true } | { deleted: false; reason: AccountDeletionRefusal }

const REFUSALS: Record<
  Exclude<AccountDeletionRefusal, 'gone'>,
  { status: number; error: string }
> = {
  'not-found': { status: 404, error: 'User not found' },
  'last-admin': { status: 400, error: 'Cannot delete the only system administrator account' },
  'still-referenced': {
    status: 409,
    error:
      'This account cannot be deleted because other records still refer to it. Nothing was deleted.',
  },
}

/** The response for a deletion that was refused. */
export function accountDeletionRefused(reason: AccountDeletionRefusal): NextResponse {
  // The same answer as every other write to a row that was deleted meanwhile
  if (reason === 'gone') return recordNotFoundResponse()
  const { status, error } = REFUSALS[reason]
  return NextResponse.json({ error }, { status })
}

function isForeignKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2003'
}

/**
 * Permanently delete a user, for "delete my account" and for an administrator's
 * permanent delete. Either everything below happens or nothing does: it is one
 * transaction, and every way it can fail is reported as a refusal.
 *
 * What goes with the user is decided by the `onDelete` rule of each relation in
 * prisma/schema.prisma:
 *
 * - The user's own records are deleted: project memberships, comments, watcher
 *   entries, ticket edit history, chat sessions, agents (MCP API keys), tokens.
 * - Content shared with a project stays, no longer attributed to anybody:
 *   tickets they reported or were assigned, activity entries, attachments they
 *   uploaded, sprints they completed, invitations they sent. The files they
 *   uploaded to a project stay readable by its members (the Upload row keeps
 *   its project); a file they uploaded for no project is left to system admins.
 *
 * Rate limit counters are not a relation: they are kept under the user's id or
 * username, and are removed here.
 *
 * The last active system administrator cannot be deleted. Administrators who
 * are deleted at the same moment are taken one at a time, so each sees whether
 * the other is still there.
 */
export async function deleteUserAccount(userId: string): Promise<AccountDeletionResult> {
  try {
    return await db.$transaction(async (tx): Promise<AccountDeletionResult> => {
      let user = await tx.user.findUnique({
        where: { id: userId },
        select: { username: true, isSystemAdmin: true, isActive: true },
      })
      if (!user) return { deleted: false, reason: 'not-found' }

      if (user.isSystemAdmin) {
        // Lock the active administrators, always in the same order. A second
        // deletion waits here until this one commits, then counts who is left.
        const activeAdmins = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "User"
          WHERE "isSystemAdmin" = true AND "isActive" = true
          ORDER BY "id"
          FOR UPDATE`
        user = await tx.user.findUnique({
          where: { id: userId },
          select: { username: true, isSystemAdmin: true, isActive: true },
        })
        if (!user) return { deleted: false, reason: 'not-found' }
        if (user.isSystemAdmin && user.isActive && activeAdmins.length <= 1) {
          return { deleted: false, reason: 'last-admin' }
        }
      }

      await tx.rateLimit.deleteMany({
        where: { identifier: { in: [userId, user.username] } },
      })
      await tx.user.delete({ where: { id: userId } })
      return { deleted: true }
    })
  } catch (error) {
    if (isForeignKeyError(error)) {
      console.error('Account deletion blocked by a foreign key:', error)
      return { deleted: false, reason: 'still-referenced' }
    }
    if (isRecordNotFoundError(error)) {
      // Another request deleted the user after this one had looked them up
      return { deleted: false, reason: 'gone' }
    }
    throw error
  }
}
