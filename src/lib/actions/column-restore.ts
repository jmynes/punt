/**
 * Persistence for restoring a board snapshot (undo/redo of a move).
 *
 * The board store restores a move by swapping in a stored snapshot of the
 * columns. The server has to end up in the same state: every moved card back
 * in its column and at its place among the other cards.
 *
 * Positions are never written as numbers. Each moved ticket is sent with the
 * ticket it sat next to in the snapshot (`afterTicketId` / `beforeTicketId`),
 * and the server computes the positions by the one rule every move obeys
 * (`src/lib/ticket-order.ts`, applied in `placeTickets()`): no two tickets can
 * end up on the same position, and the tickets the move had shifted fall back
 * into place without being written one by one.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { compareTicketRank } from '@/lib/ticket-order'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

export interface ColumnRestoreUpdate {
  ticketId: string
  /** The column the ticket returns to, and the resolution it had there */
  updates: Partial<TicketWithRelations>
  /** The ticket it sat directly below in the snapshot, or directly above */
  position: { afterTicketId: string } | { beforeTicketId: string } | Record<string, never>
}

interface ColumnRestoreMove {
  ticketId: string
  fromColumnId: string
  toColumnId: string
}

/** A ticket the server knows: not one that is still being created or pasted. */
function isSavedTicketId(id: string): boolean {
  return !id.startsWith('ticket-') && !id.startsWith('temp-')
}

/** Tickets whose column or rank differs between two snapshots of a board. */
export function changedPositions(
  before: ColumnWithTickets[],
  after: ColumnWithTickets[],
): Array<{ ticketId: string; columnId: string; order: number }> {
  const was = new Map<string, { columnId: string; order: number }>()
  for (const column of before) {
    for (const ticket of column.tickets) {
      was.set(ticket.id, { columnId: column.id, order: ticket.order })
    }
  }
  const changed: Array<{ ticketId: string; columnId: string; order: number }> = []
  for (const column of after) {
    for (const ticket of column.tickets) {
      const previous = was.get(ticket.id)
      if (previous?.columnId !== column.id || previous.order !== ticket.order) {
        changed.push({ ticketId: ticket.id, columnId: column.id, order: ticket.order })
      }
    }
  }
  return changed
}

/**
 * Work out the requests that bring the server from `current` (the board as it
 * is now) to `target` (the snapshot being restored).
 *
 * One request per moved ticket, in the snapshot's rank order, top first. Each
 * names the ticket's column, its resolution, and its neighbour in the
 * snapshot: the nearest ticket above it that is still on the board (which is
 * in place already, because the tickets above are restored first), or, for a
 * ticket that was at the very top, the nearest ticket below that did not move.
 * Tickets the move only shifted need no request.
 */
export function buildColumnRestoreUpdates(
  target: ColumnWithTickets[],
  current: ColumnWithTickets[],
  moves: ColumnRestoreMove[],
): ColumnRestoreUpdate[] {
  const movedIds = new Set(moves.map((move) => move.ticketId))
  const onBoard = new Set(current.flatMap((column) => column.tickets.map((ticket) => ticket.id)))
  const canAnchor = (id: string) => onBoard.has(id) && isSavedTicketId(id)

  // The snapshot in rank order, each ticket with the column that held it
  const snapshot = target
    .flatMap((column) => column.tickets.map((ticket) => ({ ticket, columnId: column.id })))
    .sort((a, b) => compareTicketRank(a.ticket, b.ticket))

  const updates: ColumnRestoreUpdate[] = []
  snapshot.forEach(({ ticket, columnId }, index) => {
    if (!movedIds.has(ticket.id)) return

    let position: ColumnRestoreUpdate['position'] = {}
    const above = snapshot
      .slice(0, index)
      .reverse()
      .find((entry) => canAnchor(entry.ticket.id))
    if (above) {
      position = { afterTicketId: above.ticket.id }
    } else {
      const below = snapshot
        .slice(index + 1)
        .find((entry) => !movedIds.has(entry.ticket.id) && canAnchor(entry.ticket.id))
      if (below) position = { beforeTicketId: below.ticket.id }
    }

    updates.push({
      ticketId: ticket.id,
      updates: {
        columnId,
        // Keep resolution in sync with the column the ticket returns to
        resolution: ticket.resolution,
        resolvedAt: ticket.resolvedAt,
      },
      position,
    })
  })

  return updates
}

/**
 * Bring the server (or, in demo mode, the stored demo data) to the snapshot
 * `target` after the board store has swapped it in. `current` is the board as
 * it was just before the swap.
 */
export async function persistColumnRestore(
  projectId: string,
  target: ColumnWithTickets[],
  current: ColumnWithTickets[],
  moves: ColumnRestoreMove[],
): Promise<void> {
  if (isDemoMode()) {
    const movedIds = new Set(moves.map((move) => move.ticketId))
    for (const { ticketId, columnId, order } of changedPositions(current, target)) {
      demoStorage.updateTicket(projectId, ticketId, { columnId, order })
    }
    for (const column of target) {
      for (const ticket of column.tickets) {
        if (!movedIds.has(ticket.id)) continue
        demoStorage.updateTicket(projectId, ticket.id, {
          resolution: ticket.resolution,
          resolvedAt: ticket.resolvedAt,
        })
      }
    }
    return
  }

  // One after the other: each request is placed against the result of the last
  for (const { ticketId, updates, position } of buildColumnRestoreUpdates(target, current, moves)) {
    await updateTicketAPI(projectId, ticketId, updates, position)
  }
}
