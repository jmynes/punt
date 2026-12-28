/**
 * Permanent per-project ticket numbers, and the rank of new tickets.
 *
 * Every ticket gets the next number from its project's counter
 * (`Project.nextTicketNumber`). The counter only ever increases, so deleting a
 * ticket leaves a gap rather than freeing its number: a key such as PUNT-123
 * names one ticket forever. A deleted ticket that is restored takes its own
 * number back (`claimTicketNumbers`); nothing else can.
 *
 * A new ticket's position (`order`) is the highest rank in its project plus
 * one: the bottom of its column and of its sprint. Moving tickets afterwards
 * is the business of `src/lib/ticket-positions.ts`.
 *
 * Two requests arriving together must not read the same counter or the same
 * highest rank, so allocation takes a row lock on the project first: tickets
 * entering the same project are numbered one at a time. Moves take the same
 * lock, so a move and a create cannot hand out the same rank either.
 */

import type { Prisma, PrismaClient } from '@/generated/prisma/client'

type Tx = Prisma.TransactionClient

/**
 * Limits for a transaction that allocates a ticket number. Requests for the
 * same project wait for each other inside their transactions, so they need
 * more room than Prisma's defaults of 2s to start and 5s to finish: past
 * those, the waiting creates would fail instead of queueing.
 */
export const TICKET_ALLOCATION_TRANSACTION_OPTIONS = {
  maxWait: 10_000,
  timeout: 20_000,
} as const

/** Extra time a transaction gets for each further ticket it creates. */
const TIMEOUT_PER_EXTRA_TICKET_MS = 500

/**
 * Limits for a transaction that creates `count` tickets at once. A batch holds
 * the project lock for all of its inserts, so it gets more time to finish the
 * larger it is.
 */
export function ticketAllocationTransactionOptions(count: number): {
  maxWait: number
  timeout: number
} {
  const extra = Math.max(0, count - 1) * TIMEOUT_PER_EXTRA_TICKET_MS
  return {
    maxWait: TICKET_ALLOCATION_TRANSACTION_OPTIONS.maxWait,
    timeout: TICKET_ALLOCATION_TRANSACTION_OPTIONS.timeout + extra,
  }
}

/**
 * A deleted ticket cannot be restored under its original number and id.
 * The message is safe to show to the user.
 */
export class TicketRestoreConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TicketRestoreConflictError'
  }
}

/**
 * Take a row lock on the project so concurrent allocations for the same
 * project run one at a time. Held until the transaction ends.
 *
 * Also taken by `placeTickets()` (`src/lib/ticket-positions.ts`): everything
 * that hands out ticket numbers or ranks in a project queues on this lock.
 */
export async function lockProject(tx: Tx, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`
}

/**
 * Lock several projects for a transaction that writes to more than one (a
 * ticket moving from one project to another). The locks are always taken in
 * the same order, by id, so two such transactions that meet cannot each hold
 * the lock the other is waiting for. Take every project lock the transaction
 * will need here, before anything else locks one of them.
 */
export async function lockProjects(tx: Tx, projectIds: readonly string[]): Promise<void> {
  for (const projectId of [...new Set(projectIds)].sort()) {
    await lockProject(tx, projectId)
  }
}

/**
 * Raise the project's counter past every number in use and add `count` to it.
 * Returns the counter before `count` was added: the first number of the block
 * that was just reserved. The project must already be locked.
 *
 * The counter is never trusted on its own. Tickets can arrive with numbers the
 * counter did not hand out (a database restored from an older backup, rows
 * inserted by hand), and a counter below a number in use would hand that
 * number out a second time.
 */
async function advanceCounter(tx: Tx, projectId: string, count: number): Promise<number> {
  const rows = await tx.$queryRaw<{ nextTicketNumber: number }[]>`
    UPDATE "Project"
    SET "nextTicketNumber" = GREATEST(
      "nextTicketNumber",
      COALESCE((SELECT MAX("number") FROM "Ticket" WHERE "projectId" = ${projectId}), 0) + 1
    ) + ${count}::int
    WHERE id = ${projectId}
    RETURNING "nextTicketNumber"
  `
  if (rows.length === 0) {
    throw new Error(`Project ${projectId} not found`)
  }
  return rows[0].nextTicketNumber - count
}

/**
 * Bring the project's counter up to date: at least one more than the highest
 * ticket number in the project. Never lowers it. Returns the counter, which is
 * the number the next ticket will get.
 *
 * Safe to call repeatedly. Call it, in the same transaction, after inserting
 * tickets with numbers of their own (a database import, a seed script).
 */
export async function syncTicketNumberCounter(tx: Tx, projectId: string): Promise<number> {
  await lockProject(tx, projectId)
  return advanceCounter(tx, projectId, 0)
}

/**
 * Reserve `count` consecutive numbers for tickets that are about to be created
 * in the project and return the first. Locks the project.
 *
 * Must run in the same transaction as the inserts that use the numbers, and
 * before any other write in that transaction, so that waiting requests queue
 * here rather than part-way through their work.
 */
export async function allocateTicketNumbers(
  tx: Tx,
  projectId: string,
  count: number,
): Promise<number> {
  await lockProject(tx, projectId)
  return advanceCounter(tx, projectId, count)
}

/**
 * The rank for the next ticket of the project: one after the highest rank in
 * use, in any column. Ranks are per project, not per column, so the ticket
 * lands at the bottom of its column and no ticket of the project shares its
 * position. Read it only once the project is locked, so every earlier insert
 * and move has committed and is visible.
 */
export async function nextTicketOrder(tx: Tx, projectId: string): Promise<number> {
  const highest = await tx.ticket.aggregate({ where: { projectId }, _max: { order: true } })
  return (highest._max.order ?? -1) + 1
}

/**
 * Reserve the number and the rank for a ticket that is about to be created
 * in, or moved into, the project: it goes to the bottom of its column.
 *
 * Must run in the same transaction as the insert or update that uses the
 * result, and before any other write in that transaction. Start that
 * transaction with `TICKET_ALLOCATION_TRANSACTION_OPTIONS`.
 */
export async function allocateTicketNumberAndOrder(
  tx: Tx,
  projectId: string,
): Promise<{ number: number; order: number }> {
  const number = await allocateTicketNumbers(tx, projectId, 1)
  const order = await nextTicketOrder(tx, projectId)
  return { number, order }
}

/**
 * Check that deleted tickets can come back under their original numbers and
 * ids. Locks the project, so the answer holds until the transaction ends;
 * insert the tickets in the same transaction.
 *
 * A number can be claimed only if the project handed it out before (it is
 * below the counter) and no ticket is using it now. That is what a deleted
 * ticket's number looks like, since numbers are never given to another ticket.
 *
 * @throws TicketRestoreConflictError naming the first ticket that cannot be restored
 */
export async function claimTicketNumbers(
  tx: Tx,
  projectId: string,
  claims: Array<{ id: string; number: number }>,
): Promise<void> {
  if (claims.length === 0) return

  await lockProject(tx, projectId)
  const counter = await advanceCounter(tx, projectId, 0)

  // One after the other: a transaction has a single connection
  const project = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { key: true },
  })
  const numbersInUse = await tx.ticket.findMany({
    where: { projectId, number: { in: claims.map((c) => c.number) } },
    select: { number: true },
  })
  const idsInUse = await tx.ticket.findMany({
    where: { id: { in: claims.map((c) => c.id) } },
    select: { id: true },
  })
  const usedNumbers = new Set(numbersInUse.map((t) => t.number))
  const usedIds = new Set(idsInUse.map((t) => t.id))

  for (const claim of claims) {
    const key = `${project.key}-${claim.number}`
    if (usedIds.has(claim.id)) {
      throw new TicketRestoreConflictError(
        `${key} cannot be restored: the ticket still exists or was already restored`,
      )
    }
    if (usedNumbers.has(claim.number)) {
      throw new TicketRestoreConflictError(
        `${key} cannot be restored: its number is in use by another ticket`,
      )
    }
    if (claim.number >= counter) {
      throw new TicketRestoreConflictError(
        `${key} cannot be restored: this project has not issued that number`,
      )
    }
  }
}

/**
 * Make sure a number that is about to leave the project (its ticket is being
 * deleted or moved away) is never handed out again, even if the counter had
 * fallen behind it. Does nothing, and takes no lock, when the counter is
 * already past the number, which is the normal case.
 *
 * Call it in the transaction that removes the ticket from the project, so the
 * counter moves only if the ticket really leaves.
 */
export async function retireTicketNumber(
  client: Pick<Tx, '$executeRaw'>,
  projectId: string,
  number: number,
): Promise<void> {
  await client.$executeRaw`
    UPDATE "Project"
    SET "nextTicketNumber" = ${number}::int + 1
    WHERE id = ${projectId} AND "nextTicketNumber" <= ${number}::int
  `
}

export interface TicketCounterBackfillResult {
  projectId: string
  key: string
  /** Highest ticket number in the project (0 when it has no tickets) */
  highest: number
  /** The counter before the backfill */
  before: number
  /** The counter after the backfill */
  after: number
}

/**
 * Bring the ticket counter of every project up to date, for a database that
 * was created before the counter existed (where every project starts at the
 * column default of 1) or that had tickets inserted around it.
 *
 * Idempotent: a counter that is already past the highest number is left alone.
 */
export async function backfillTicketNumberCounters(
  client: Pick<PrismaClient, 'project' | 'ticket' | '$transaction'>,
): Promise<TicketCounterBackfillResult[]> {
  const projects = await client.project.findMany({
    select: { id: true, key: true, nextTicketNumber: true },
    orderBy: { key: 'asc' },
  })

  const results: TicketCounterBackfillResult[] = []
  for (const project of projects) {
    const after = await client.$transaction((tx) => syncTicketNumberCounter(tx, project.id))
    const highest = await client.ticket.aggregate({
      where: { projectId: project.id },
      _max: { number: true },
    })
    results.push({
      projectId: project.id,
      key: project.key,
      highest: highest._max.number ?? 0,
      before: project.nextTicketNumber,
      after,
    })
  }
  return results
}
