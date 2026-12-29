import type { Prisma } from '@/generated/prisma/client'

/**
 * Lock the active system administrators for the rest of the transaction and
 * return their ids.
 *
 * Every change that can take an active administrator away (deleting one,
 * disabling one, removing the admin flag) calls this first, inside its
 * transaction, and decides on the list it returns. The rows are always locked
 * in the same order, so two such changes take turns: the second waits here
 * until the first has committed and then sees who is left. Counting without
 * the lock let two requests each see "two administrators" and remove one each.
 */
export async function lockActiveSystemAdmins(tx: Prisma.TransactionClient): Promise<string[]> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "User"
    WHERE "isSystemAdmin" = true AND "isActive" = true
    ORDER BY "id"
    FOR UPDATE`
  return rows.map((row) => row.id)
}

/**
 * Whether taking `userId` out of the active administrators would leave none.
 * `activeAdminIds` is what `lockActiveSystemAdmins` returned in this transaction.
 */
export function isLastActiveSystemAdmin(activeAdminIds: string[], userId: string): boolean {
  return activeAdminIds.includes(userId) && activeAdminIds.length <= 1
}

export const LAST_ADMIN_ERROR = 'Cannot remove or disable the last system administrator'
