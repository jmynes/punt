/**
 * Deleted accounts.
 *
 * Deleting a user removes the User row, and with it everything private: the
 * password, 2FA, API keys, sessions, memberships. What the user wrote stays:
 * comments, activity entries, the tickets they reported. So that this history
 * still says who it was, `deleteUserAccount()` writes one `DeletedUser` row in
 * the same transaction, and marks every row that pointed at the user with the
 * id of that record (`Comment.deletedAuthorId`, `TicketActivity.deletedUserId`,
 * `Ticket.deletedCreatorId`, `Attachment.deletedUploaderId`,
 * `Sprint.deletedCompletedById`). These are plain columns, not relations: the
 * user row they named is gone, and the record itself can be erased.
 *
 * Who sees what:
 * - Everybody who can see the content sees the NAME, marked as deleted. That
 *   is all the project routes ever return: `{ id, name }`.
 * - The username, email address and dates are for system administrators, and
 *   are returned by `/api/admin/deleted-users` only.
 * - An administrator can erase a record. The content then says "Deleted user"
 *   and nothing else: `name` is null.
 *
 * The name is read through the record, never copied onto the rows, so there
 * is one place to erase it from.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import type { DeletedUserRecord, DeletedUserSummary } from '@/lib/deleted-user-label'

export type { DeletedUserRecord, DeletedUserSummary } from '@/lib/deleted-user-label'

type Tx = Prisma.TransactionClient

/**
 * Keep the record of an account that is about to be deleted, and mark what it
 * leaves behind. Call inside the deleting transaction, BEFORE the user row is
 * deleted: afterwards the database has already set the references to null.
 *
 * Throws P2002 when the record exists: another request is deleting, or has
 * deleted, the same user.
 *
 * @param deletedByName - The administrator's name, or null when users delete
 *   their own account
 */
export async function recordDeletedUser(
  tx: Tx,
  user: {
    id: string
    name: string
    username: string
    email: string | null
    avatarColor: string | null
    createdAt: Date
  },
  deletedByName: string | null,
): Promise<void> {
  await tx.deletedUser.create({
    data: {
      id: user.id,
      name: user.name.trim() || user.username,
      username: user.username,
      email: user.email,
      avatarColor: user.avatarColor,
      joinedAt: user.createdAt,
      deletedByName,
    },
  })

  // Raw statements on purpose: an update through the client also moves
  // `updatedAt`, and a comment whose `updatedAt` differs is shown as edited.
  await tx.$executeRaw`UPDATE "Comment" SET "deletedAuthorId" = ${user.id} WHERE "authorId" = ${user.id}`
  await tx.$executeRaw`UPDATE "TicketActivity" SET "deletedUserId" = ${user.id} WHERE "userId" = ${user.id}`
  await tx.$executeRaw`UPDATE "Ticket" SET "deletedCreatorId" = ${user.id} WHERE "creatorId" = ${user.id}`
  await tx.$executeRaw`UPDATE "Attachment" SET "deletedUploaderId" = ${user.id} WHERE "uploaderId" = ${user.id}`
  await tx.$executeRaw`UPDATE "Sprint" SET "deletedCompletedById" = ${user.id} WHERE "completedById" = ${user.id}`
}

/**
 * The names of deleted users, by id, in one query. Ids without a record (it
 * was erased) are simply not in the map.
 */
export async function loadDeletedUserNames(
  ids: Iterable<string | null | undefined>,
): Promise<Map<string, string>> {
  const wanted = [...new Set([...ids].filter((id): id is string => !!id))]
  if (wanted.length === 0) return new Map()
  const records = await db.deletedUser.findMany({
    where: { id: { in: wanted } },
    select: { id: true, name: true },
  })
  return new Map(records.map((r) => [r.id, r.name]))
}

/**
 * What a response says about the deleted user a row refers to: null when the
 * row refers to none, the name when the record is there, `name: null` when it
 * was erased.
 */
export function toDeletedUserSummary(
  id: string | null | undefined,
  names: ReadonlyMap<string, string>,
): DeletedUserSummary | null {
  if (!id) return null
  return { id, name: names.get(id) ?? null }
}

/**
 * A comment as the API returns it: `deletedAuthor` in place of the raw column.
 * Null for a comment whose author still has an account.
 */
export function withDeletedAuthor<T extends { deletedAuthorId: string | null }>(
  comment: T,
  names: ReadonlyMap<string, string>,
): Omit<T, 'deletedAuthorId'> & { deletedAuthor: DeletedUserSummary | null } {
  const { deletedAuthorId, ...rest } = comment
  return { ...rest, deletedAuthor: toDeletedUserSummary(deletedAuthorId, names) }
}

/**
 * Tickets as the API returns them: `deletedCreator` in place of the raw
 * column, from the records, in one query for all of them. Null for a ticket
 * that has a reporter: the one it had first may have been deleted, but the
 * ticket was given another since.
 */
export async function withDeletedCreators<T extends Record<string, unknown>>(
  tickets: T[],
): Promise<Array<Omit<T, 'deletedCreatorId'> & { deletedCreator: DeletedUserSummary | null }>> {
  const former = (ticket: T) =>
    !ticket.creatorId && typeof ticket.deletedCreatorId === 'string'
      ? ticket.deletedCreatorId
      : null
  const names = await loadDeletedUserNames(tickets.map(former))
  return tickets.map((ticket) => {
    const { deletedCreatorId: _column, ...rest } = ticket
    return { ...rest, deletedCreator: toDeletedUserSummary(former(ticket), names) }
  })
}

/** A record as the admin routes return it. */
export function toDeletedUserRecord(row: {
  id: string
  name: string
  username: string
  email: string | null
  avatarColor: string | null
  joinedAt: Date
  deletedAt: Date
  deletedByName: string | null
}): DeletedUserRecord {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    email: row.email,
    avatarColor: row.avatarColor,
    joinedAt: row.joinedAt.toISOString(),
    deletedAt: row.deletedAt.toISOString(),
    deletedByName: row.deletedByName,
  }
}
