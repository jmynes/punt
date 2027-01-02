import { NextResponse } from 'next/server'
import type { Prisma } from '@/generated/prisma/client'
import {
  isRecordNotFoundError,
  isUniqueConstraintError,
  recordNotFoundResponse,
} from '@/lib/api-utils'
import { removeAvatarFile } from '@/lib/avatar-file'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { recordDeletedUser } from '@/lib/deleted-users'
import { loggableError } from '@/lib/loggable-error'
import { lockProjectMemberships, OWNER_ROLE } from '@/lib/project-owners'
import { isLastActiveSystemAdmin, lockActiveSystemAdmins } from '@/lib/system-admins'

/**
 * Why a user could not be deleted. Nothing has been deleted when one of these
 * is returned.
 */
export type AccountDeletionRefusal =
  /** There is no such user. */
  | { reason: 'not-found' }
  /**
   * The user was there when this deletion looked them up and was deleted by
   * another request before it could (the same request sent twice).
   */
  | { reason: 'gone' }
  /** The user is the only active system administrator. */
  | { reason: 'last-admin' }
  /**
   * The user is the only owner of these projects (their keys, sorted). The
   * projects would be left with no owner; a project the user is alone in would
   * be left with nobody at all.
   */
  | { reason: 'sole-owner'; projectKeys: string[] }
  /**
   * A row somewhere still refers to the user through a foreign key that neither
   * cascades nor sets null. Every relation in the schema has such a rule, so
   * this means the database is behind the schema (`pnpm db:push` not run).
   */
  | { reason: 'still-referenced' }

export type AccountDeletionResult =
  { deleted: true } | ({ deleted: false } & AccountDeletionRefusal)

const REFUSALS: Record<
  Exclude<AccountDeletionRefusal['reason'], 'gone' | 'sole-owner'>,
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

/**
 * Why a deletion was refused, in words, with the status that goes with it.
 *
 * @param refusal - What `deleteUserAccount` returned
 * @param whose - 'own' when users delete their own account, 'other' when an
 *   administrator deletes somebody else's: only the wording differs
 */
export function describeAccountDeletionRefusal(
  refusal: Exclude<AccountDeletionRefusal, { reason: 'gone' }>,
  whose: 'own' | 'other' = 'own',
): { status: number; error: string; projectKeys?: string[] } {
  if (refusal.reason === 'sole-owner') {
    const { projectKeys } = refusal
    const noun = projectKeys.length === 1 ? 'project' : 'projects'
    const projects = `${noun} ${projectKeys.join(', ')}`
    const error =
      whose === 'own'
        ? `You are the only owner of ${projects}. Make another member an owner or delete the ${noun} first, then delete your account.`
        : `This user is the only owner of ${projects}. Make another member an owner or delete the ${noun} first.`
    return { status: 400, error, projectKeys }
  }
  return REFUSALS[refusal.reason]
}

/**
 * The response for a deletion that was refused.
 *
 * @param refusal - What `deleteUserAccount` returned
 * @param whose - 'own' when users delete their own account, 'other' when an
 *   administrator deletes somebody else's: only the wording differs
 */
export function accountDeletionRefused(
  refusal: AccountDeletionRefusal,
  whose: 'own' | 'other' = 'own',
): NextResponse {
  // The same answer as every other write to a row that was deleted meanwhile
  if (refusal.reason === 'gone') return recordNotFoundResponse()
  const { status, ...body } = describeAccountDeletionRefusal(refusal, whose)
  return NextResponse.json(body, { status })
}

function isForeignKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2003'
}

/**
 * The keys of the projects that would have no owner without this user, sorted.
 *
 * The memberships of every project the user owns are locked for the rest of
 * the transaction (`lockProjectMemberships`, the lock a change of role and the
 * removal of a member take too), always in the same order. So nobody can stop being an owner
 * of those projects (removed, given another role, or deleted with their own
 * account) between this check and the deletion: such a change waits until the
 * deletion has committed, and one that was under way is waited for here and
 * counted as it ended. Two owners who delete their accounts at the same moment
 * take turns, and the second finds itself the only one left.
 */
async function projectsLeftWithoutOwner(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<string[]> {
  const owned = await tx.projectMember.findMany({
    where: { userId, role: { name: OWNER_ROLE } },
    select: { projectId: true },
  })
  if (owned.length === 0) return []
  const projectIds = owned.map((membership) => membership.projectId)

  await lockProjectMemberships(tx, projectIds)

  // Read again, now that nothing can change under us
  const projects = await tx.project.findMany({
    where: {
      members: { some: { userId, role: { name: OWNER_ROLE } } },
      NOT: { members: { some: { userId: { not: userId }, role: { name: OWNER_ROLE } } } },
    },
    select: { key: true },
    orderBy: { key: 'asc' },
  })
  return projects.map((project) => project.key)
}

/** What a deletion needs to know about the user, the record of the account included. */
const DELETION_SELECT = {
  username: true,
  isSystemAdmin: true,
  avatar: true,
  name: true,
  email: true,
  avatarColor: true,
  createdAt: true,
} as const

/** The name an administrator is recorded under as the one who deleted an account. */
async function displayNameOf(tx: Prisma.TransactionClient, userId: string): Promise<string> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { name: true, username: true },
  })
  return user?.name.trim() || user?.username || 'An administrator'
}

/**
 * Permanently delete a user, for "delete my account" and for an administrator's
 * permanent delete. Either everything below happens or nothing does: it is one
 * transaction, and every way it can fail is reported as a refusal.
 *
 * What goes with the user is decided by the `onDelete` rule of each relation in
 * prisma/schema.prisma:
 *
 * - The user's own records are deleted: project memberships, watcher entries,
 *   ticket edit history, chat sessions, agents (MCP API keys), tokens.
 * - Content shared with a project stays: comments, tickets they reported or
 *   were assigned, activity entries, attachments they
 *   uploaded, sprints they completed, invitations they sent. The files they
 *   uploaded to a project stay readable by its members (the Upload row keeps
 *   its project); a file they uploaded for no project is left to system admins.
 *
 * What stays keeps saying who it was by: one `DeletedUser` row is written here,
 * and the comments, activity entries, tickets, attachments and sprints that
 * pointed at the user are marked with its id (see `@/lib/deleted-users`).
 *
 * @param userId - The user to delete
 * @param actingUserId - Who is deleting: the same id when users delete their
 *   own account, an administrator's otherwise (recorded by name)
 *
 * Rate limit counters are not a relation: they are kept under the user's id or
 * username, and are removed here. So are the other places that name the
 * account without a relation: the id in `SystemSettings.updatedBy` is cleared,
 * and invitations sent to the account's email address are deleted. The avatar file is removed once the
 * transaction has committed.
 *
 * Two things are refused, each decided under a lock so that requests arriving
 * at the same moment are taken one at a time:
 *
 * - The last active system administrator cannot be deleted.
 * - The only owner of a project cannot be deleted, whether or not the project
 *   has other members: they make somebody else an owner, or delete the
 *   project, first.
 */
export async function deleteUserAccount(
  userId: string,
  actingUserId: string,
): Promise<AccountDeletionResult> {
  let avatar: string | null = null
  try {
    const result = await db.$transaction(async (tx): Promise<AccountDeletionResult> => {
      let user = await tx.user.findUnique({
        where: { id: userId },
        select: DELETION_SELECT,
      })
      if (!user) return { deleted: false, reason: 'not-found' }

      if (user.isSystemAdmin) {
        // A second deletion (or demotion: see the admin user routes) waits
        // here until this one commits, then counts who is left.
        const activeAdmins = await lockActiveSystemAdmins(tx)
        user = await tx.user.findUnique({
          where: { id: userId },
          select: DELETION_SELECT,
        })
        if (!user) return { deleted: false, reason: 'not-found' }
        if (isLastActiveSystemAdmin(activeAdmins, userId)) {
          return { deleted: false, reason: 'last-admin' }
        }
      }

      const projectKeys = await projectsLeftWithoutOwner(tx, userId)
      if (projectKeys.length > 0) {
        return { deleted: false, reason: 'sole-owner', projectKeys }
      }

      // The record of the account, and the mark on what the user wrote: before
      // the delete, which sets those references to null
      await recordDeletedUser(
        tx,
        { id: userId, ...user },
        actingUserId === userId ? null : await displayNameOf(tx, actingUserId),
      )

      await tx.rateLimit.deleteMany({
        where: { identifier: { in: [userId, user.username] } },
      })
      // What names the account without being a relation of it: the id kept
      // as "settings last changed by" (raw SQL, so the settings' own
      // `updatedAt` does not move), and invitations sent to its address
      await tx.$executeRaw`
        UPDATE "SystemSettings" SET "updatedBy" = NULL WHERE "updatedBy" = ${userId}`
      if (user.email) {
        await tx.invitation.deleteMany({ where: { email: equalsIgnoreCase(user.email) } })
      }
      await tx.user.delete({ where: { id: userId } })
      avatar = user.avatar
      return { deleted: true }
    })

    if (result.deleted) {
      // Only now: a file cannot be put back if the transaction rolls back
      await removeAvatarFile(avatar)
    }
    return result
  } catch (error) {
    if (isForeignKeyError(error)) {
      console.error('Account deletion blocked by a foreign key:', loggableError(error))
      return { deleted: false, reason: 'still-referenced' }
    }
    if (isRecordNotFoundError(error) || isUniqueConstraintError(error)) {
      // Another request deleted the user after this one had looked them up.
      // (The unique constraint is the record of the deleted account: the other
      // request wrote it first.)
      return { deleted: false, reason: 'gone' }
    }
    throw error
  }
}
