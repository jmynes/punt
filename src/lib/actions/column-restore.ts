/**
 * Persistence plan for restoring a board snapshot (undo/redo of a move).
 *
 * The board store restores a move by swapping in a stored snapshot of the
 * columns. The server has to end up in the same state: every moved card back
 * in its column *and* at its exact order, and every card the move shifted
 * back at its own order. Writing only `columnId` leaves the moved cards with
 * the order they had in the other column, which ties with their neighbours.
 */

import type { ColumnWithTickets, TicketWithRelations } from '@/types'

export interface ColumnRestoreUpdate {
  ticketId: string
  updates: Partial<TicketWithRelations>
}

interface ColumnRestoreMove {
  ticketId: string
  fromColumnId: string
  toColumnId: string
}

/**
 * Work out the ticket updates that bring the server from `current` (the board
 * as it is now) to `target` (the snapshot being restored).
 *
 * - Moved tickets always get their column, order and resolution written.
 * - Other tickets in the columns the move touched get their order written
 *   when it differs between the two snapshots.
 * - Tickets in untouched columns are left alone.
 *
 * Moved tickets come first, in the order of `moves`.
 */
export function buildColumnRestoreUpdates(
  target: ColumnWithTickets[],
  current: ColumnWithTickets[],
  moves: ColumnRestoreMove[],
): ColumnRestoreUpdate[] {
  const movedIds = new Set(moves.map((move) => move.ticketId))
  const touchedColumnIds = new Set(moves.flatMap((move) => [move.fromColumnId, move.toColumnId]))

  const currentPositions = new Map<string, { columnId: string; order: number }>()
  for (const column of current) {
    for (const ticket of column.tickets) {
      currentPositions.set(ticket.id, { columnId: column.id, order: ticket.order })
    }
  }

  const movedUpdates = new Map<string, ColumnRestoreUpdate>()
  const shiftedUpdates: ColumnRestoreUpdate[] = []

  for (const column of target) {
    for (const ticket of column.tickets) {
      if (movedIds.has(ticket.id)) {
        movedUpdates.set(ticket.id, {
          ticketId: ticket.id,
          updates: {
            columnId: column.id,
            order: ticket.order,
            // Keep resolution in sync with the column the ticket returns to
            resolution: ticket.resolution,
            resolvedAt: ticket.resolvedAt,
          },
        })
        continue
      }

      const position = currentPositions.get(ticket.id)
      if (!position) continue
      if (!touchedColumnIds.has(column.id) && !touchedColumnIds.has(position.columnId)) continue

      if (position.columnId !== column.id) {
        shiftedUpdates.push({
          ticketId: ticket.id,
          updates: { columnId: column.id, order: ticket.order },
        })
      } else if (position.order !== ticket.order) {
        shiftedUpdates.push({ ticketId: ticket.id, updates: { order: ticket.order } })
      }
    }
  }

  const orderedMoved = moves
    .map((move) => movedUpdates.get(move.ticketId))
    .filter((update): update is ColumnRestoreUpdate => update !== undefined)

  return [...orderedMoved, ...shiftedUpdates]
}
