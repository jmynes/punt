/**
 * Changes of a project's roles and memberships, one at a time.
 *
 * Who may make such a change depends on rank and permissions, which are
 * themselves rows that another such change can move: a reorder, an edit of the
 * acting user's own role, their demotion. So the check and the write belong
 * together: both run in one transaction that holds the project's lock. A
 * change that arrives meanwhile waits, and is then decided by what the first
 * one left.
 *
 * In `change`, read everything the decision depends on through `tx` (the
 * helpers of `check.ts` and `requirePermission` take it as their last
 * argument). What was read before the lock may be out of date.
 *
 * Lock order: the project first (`lockProject`), then its memberships
 * (`lockProjectMemberships`, only where the last Owner is at stake). Nothing
 * takes them the other way round; an account deletion takes only the second.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { lockProject, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'

export async function changeUnderProjectLock<T>(
  projectId: string,
  change: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(
    async (tx) => {
      await lockProject(tx, projectId)
      return change(tx)
    },
    // The same lock the ticket placements queue on, with the same patience
    TICKET_ALLOCATION_TRANSACTION_OPTIONS,
  )
}
