/**
 * Server side of the ticket position rule (`src/lib/ticket-order.ts`).
 *
 * Every write of `Ticket.order`, and every change of `Ticket.columnId` that
 * says where the ticket should land, goes through `placeTickets()`: it locks
 * the project row, reads the project's tickets, works out every rank with the
 * shared rule and writes the ranks that changed, all inside the caller's
 * transaction. Requests for one project therefore run one at a time, and each
 * leaves ranks 0..n-1 with no two tickets on the same one.
 *
 * Callers never compute a position themselves: they say where the tickets go
 * (column, neighbour or index, and the tickets in the order they want) and
 * read the result.
 *
 * IMPORTANT: server-only (imports the Prisma client types and runs SQL).
 */

import type { Prisma, PrismaClient } from '@/generated/prisma/client'
import { lockProject, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import {
  applyPlacements,
  type PlacedTicket,
  type RankedTicket,
  type TicketPlacement,
  TicketPlacementError,
} from '@/lib/ticket-order'

type Tx = Prisma.TransactionClient

export interface PlacementResult {
  /** Every ticket of the project in rank order, as it is now stored */
  tickets: PlacedTicket[]
  /** Ids of the tickets whose rank or column this call changed */
  changedIds: string[]
}

/** Positions two or more tickets share, before a repair. */
export interface TicketTieCount {
  /** Positions of a column held by more than one ticket */
  columnTieGroups: number
  /** Tickets sitting on such a position */
  columnTiedTickets: number
  /** Ranks of the project held by more than one ticket (in any column) */
  rankTieGroups: number
}

function countGroups(keys: string[]): { groups: number; members: number } {
  const counts = new Map<string, number>()
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  let groups = 0
  let members = 0
  for (const count of counts.values()) {
    if (count > 1) {
      groups++
      members += count
    }
  }
  return { groups, members }
}

/** How many positions are shared in a set of tickets of one project. */
export function countTicketTies(
  tickets: ReadonlyArray<Pick<RankedTicket, 'columnId' | 'order'>>,
): TicketTieCount {
  const inColumns = countGroups(tickets.map((ticket) => `${ticket.columnId}\u0000${ticket.order}`))
  const inProject = countGroups(tickets.map((ticket) => String(ticket.order)))
  return {
    columnTieGroups: inColumns.groups,
    columnTiedTickets: inColumns.members,
    rankTieGroups: inProject.groups,
  }
}

async function readRanks(tx: Tx, projectId: string) {
  return tx.ticket.findMany({
    where: { projectId },
    select: { id: true, columnId: true, order: true, updatedAt: true, number: true },
  })
}

/**
 * Place tickets of one project and renumber the project: the single writer of
 * ticket positions. `placements` are applied in order, each on the result of
 * the one before; an empty list only renumbers (the repair for ties).
 *
 * Locks the project until the transaction ends, so make it the first write of
 * the transaction and start that transaction with
 * `TICKET_ALLOCATION_TRANSACTION_OPTIONS`. Tickets named in a placement get a
 * new `updatedAt` when they actually move; tickets that are only shifted by
 * someone else's move do not.
 *
 * @throws TicketPlacementError (answer 400) when a ticket, neighbour or column
 *   is not part of the project
 */
export async function placeTickets(
  tx: Tx,
  projectId: string,
  placements: readonly TicketPlacement[] = [],
): Promise<PlacementResult> {
  await lockProject(tx, projectId)

  const targetColumnIds = [...new Set(placements.flatMap((placement) => placement.columnId ?? []))]
  if (targetColumnIds.length > 0) {
    const columns = await tx.column.findMany({
      where: { projectId, id: { in: targetColumnIds } },
      select: { id: true },
    })
    if (columns.length !== targetColumnIds.length) {
      throw new TicketPlacementError('Target column not found or does not belong to project')
    }
  }

  const current = await readRanks(tx, projectId)
  const placed = applyPlacements(current, placements)

  const before = new Map(current.map((ticket) => [ticket.id, ticket]))
  const named = new Set(placements.flatMap((placement) => placement.ticketIds))
  const changed = placed.filter((ticket) => {
    const was = before.get(ticket.id)
    return was !== undefined && (was.order !== ticket.order || was.columnId !== ticket.columnId)
  })

  if (changed.length > 0) {
    const now = new Date()
    await tx.$executeRaw`
      UPDATE "Ticket" AS t
      SET "order" = v.new_order,
          "columnId" = v.new_column,
          "updatedAt" = CASE WHEN v.touch THEN ${now}::timestamp(3) ELSE t."updatedAt" END
      FROM unnest(
        ${changed.map((ticket) => ticket.id)}::text[],
        ${changed.map((ticket) => ticket.order)}::int[],
        ${changed.map((ticket) => ticket.columnId)}::text[],
        ${changed.map((ticket) => named.has(ticket.id))}::boolean[]
      ) AS v(id, new_order, new_column, touch)
      WHERE t.id = v.id AND t."projectId" = ${projectId}
    `
  }

  return { tickets: placed, changedIds: changed.map((ticket) => ticket.id) }
}

/**
 * Move one ticket to the bottom of another column and write `data` with it,
 * in one transaction: a status change made outside the ticket routes. Only
 * the GitHub webhook still uses it; the chat assistant and the git hook
 * change a ticket with `updateTicket()` (`src/lib/ticket-update.ts`), which
 * also couples the resolution, logs the change and keeps the sprint history.
 * `data` must not contain `order`.
 */
export async function moveTicketToColumn(
  client: Pick<PrismaClient, '$transaction'>,
  projectId: string,
  ticketId: string,
  columnId: string,
  data: Omit<Prisma.TicketUpdateInput, 'order' | 'column' | 'project'> = {},
): Promise<void> {
  await client.$transaction(async (tx) => {
    await placeTickets(tx, projectId, [{ ticketIds: [ticketId], columnId }])
    if (Object.keys(data).length > 0) {
      await tx.ticket.update({ where: { id: ticketId }, data, select: { id: true } })
    }
  }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
}

/** A repair rewrites up to every ticket of a project in one transaction. */
const REPAIR_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 60_000 } as const

export interface TicketOrderRepairResult extends TicketTieCount {
  projectId: string
  key: string
  /** Tickets in the project */
  tickets: number
  /** Tickets whose stored rank changed */
  renumbered: number
}

/**
 * Give every ticket of every project its own rank, for a database written by
 * versions that let positions tie (or that numbered each column on its own).
 *
 * Tickets keep the order they were shown in: by current `order`, tied ones by
 * the older `updatedAt` first, then by the lower number. Tickets that were not
 * tied keep their relative order. Idempotent: a project whose ranks are
 * already 0..n-1 is left untouched.
 */
export async function repairTicketOrders(
  client: Pick<PrismaClient, 'project' | '$transaction'>,
): Promise<TicketOrderRepairResult[]> {
  const projects = await client.project.findMany({
    select: { id: true, key: true },
    orderBy: { key: 'asc' },
  })

  const results: TicketOrderRepairResult[] = []
  for (const project of projects) {
    const result = await client.$transaction(async (tx) => {
      await lockProject(tx, project.id)
      const ties = countTicketTies(await readRanks(tx, project.id))
      const { tickets, changedIds } = await placeTickets(tx, project.id)
      return { ...ties, tickets: tickets.length, renumbered: changedIds.length }
    }, REPAIR_TRANSACTION_OPTIONS)
    results.push({ projectId: project.id, key: project.key, ...result })
  }
  return results
}

export { TicketPlacementError }
