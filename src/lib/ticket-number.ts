/**
 * Per-project ticket numbers and column positions for new tickets.
 *
 * A ticket's number is the highest number in its project plus one, and its
 * position is the highest position in its column plus one. Read on their own,
 * two requests arriving together see the same highest values: one insert then
 * fails on the unique (projectId, number) constraint, and positions tie
 * silently. Allocation therefore takes a row lock on the project first, so
 * tickets entering the same project are numbered one at a time.
 */

import type { Prisma } from '@/generated/prisma/client'

type Tx = Prisma.TransactionClient

/**
 * Limits for a transaction that allocates a ticket number. Requests for the
 * same project wait for each other inside their transactions, so a large
 * batch (a paste or an undo of many tickets) needs more room than Prisma's
 * defaults of 2s to start and 5s to finish: past those, the waiting creates
 * would fail instead of queueing.
 */
export const TICKET_ALLOCATION_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 20_000,
} as const

/**
 * Take a row lock on the project so concurrent allocations for the same
 * project run one at a time. Held until the transaction ends.
 */
async function lockProject(tx: Tx, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`
}

/**
 * Reserve the number and the column position for a ticket that is about to be
 * created in, or moved into, the project. The column must belong to the
 * project.
 *
 * Must run in the same transaction as the insert or update that uses the
 * result, and before any other write in that transaction, so that waiting
 * requests queue here rather than part-way through their work. Start that
 * transaction with `TICKET_ALLOCATION_TRANSACTION_OPTIONS`.
 */
export async function allocateTicketNumberAndOrder(
  tx: Tx,
  projectId: string,
  columnId: string,
): Promise<{ number: number; order: number }> {
  await lockProject(tx, projectId)

  // Read only after the lock is held: by then every earlier allocation for
  // this project has committed and is visible.
  const highestNumber = await tx.ticket.aggregate({
    where: { projectId },
    _max: { number: true },
  })
  const highestOrder = await tx.ticket.aggregate({
    where: { columnId },
    _max: { order: true },
  })

  return {
    number: (highestNumber._max.number ?? 0) + 1,
    order: (highestOrder._max.order ?? -1) + 1,
  }
}
