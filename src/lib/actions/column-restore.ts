/**
 * Putting tickets back where they were (undo/redo of a move).
 *
 * An undo entry remembers the board as it was (a snapshot). Between the move
 * and its undo the board changes: tickets are created, deleted, edited and
 * moved, by this user and by others. Swapping the snapshot back in would undo
 * all of that in the store and none of it on the server. Instead only the
 * moved tickets go back, each to the column it was in and next to the ticket
 * it sat by, on the board as it is NOW; everything else stays as it is.
 *
 * Positions are never written as numbers. Each moved ticket is named with the
 * ticket it sat next to in the snapshot (`afterTicketId` / `beforeTicketId`),
 * and both sides compute the positions by the one rule every move obeys
 * (`src/lib/ticket-order.ts`): the board store through its `placeTickets()`,
 * the server through `placeTickets()` in `src/lib/ticket-positions.ts`. The
 * same placements on the same board give the same result, so the store does
 * not jump when the server answers, and no two tickets can end up on one
 * position.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import type { ActivityExchange } from '@/lib/actions/activity-tokens'
import type { BoardPlaces } from '@/lib/actions/types'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { compareTicketRank, type TicketPlacement } from '@/lib/ticket-order'
import { useBoardStore } from '@/stores/board-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

/** The ticket a restored ticket sat directly below in the snapshot, or directly above. */
export type RestorePosition =
  { afterTicketId: string } | { beforeTicketId: string } | Record<string, never>

export interface ColumnRestoreUpdate {
  ticketId: string
  /**
   * The column the ticket returns to and, when that is another column than
   * the one it is in now, the resolution it had there
   */
  updates: Partial<TicketWithRelations>
  /** The ticket it sat directly below in the snapshot, or directly above */
  position: RestorePosition
}

export interface RestoreOptions {
  /**
   * Restore the rank and leave the column alone: the ticket goes back next to
   * its neighbour and stays in the column it is in now. For moves made in the
   * sprint and backlog tables, where a row's place is its rank and somebody
   * may have changed its status since.
   */
  rankOnly?: boolean
}

/** A moved ticket of an undo entry; only its id matters here. */
interface ColumnRestoreMove {
  ticketId: string
  fromColumnId?: string
  toColumnId?: string
}

/** A ticket the server knows: not one that is still being created or pasted. */
function isSavedTicketId(id: string): boolean {
  return !id.startsWith('ticket-') && !id.startsWith('temp-')
}

export { boardPlaces } from '@/lib/actions/board-places'

export function hasRestorePosition(position: RestorePosition): boolean {
  return 'afterTicketId' in position || 'beforeTicketId' in position
}

/** A copy of a board that later changes to the store cannot reach. */
export function copyColumns(columns: ColumnWithTickets[]): ColumnWithTickets[] {
  return columns.map((column) => ({ ...column, tickets: column.tickets.map((t) => ({ ...t })) }))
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
 * Work out the steps that put the moved tickets back where `target` (the
 * snapshot) had them, on `current` (the board as it is now).
 *
 * One step per moved ticket that is still on the board, in the snapshot's
 * rank order, top first. Each names the ticket's column and its neighbour in
 * the snapshot: the nearest ticket above it that is still on the board (which
 * is in place already, because the tickets above are restored first), or, for
 * a ticket that was at the very top, the nearest ticket below that did not
 * move. A ticket that returns to another column also gets the resolution it
 * had there. Tickets the move only shifted need no step, and neither does
 * anything that was created, deleted, edited or moved since.
 *
 * With `rankOnly` a step names the neighbour and nothing else: the ticket
 * keeps the column and the resolution it has now.
 */
export function buildColumnRestoreUpdates(
  target: BoardPlaces,
  current: BoardPlaces,
  moves: ColumnRestoreMove[],
  { rankOnly = false }: RestoreOptions = {},
): ColumnRestoreUpdate[] {
  const movedIds = new Set(moves.map((move) => move.ticketId))
  const columnNow = new Map<string, string>()
  for (const column of current) {
    for (const ticket of column.tickets) columnNow.set(ticket.id, column.id)
  }
  const columnIds = new Set(current.map((column) => column.id))
  const canAnchor = (id: string) => columnNow.has(id) && isSavedTicketId(id)

  // The snapshot in rank order, each ticket with the column that held it
  const snapshot = target
    .flatMap((column) => column.tickets.map((ticket) => ({ ticket, columnId: column.id })))
    .sort((a, b) =>
      compareTicketRank(
        { ...a.ticket, columnId: a.columnId },
        { ...b.ticket, columnId: b.columnId },
      ),
    )

  const updates: ColumnRestoreUpdate[] = []
  snapshot.forEach(({ ticket, columnId }, index) => {
    if (!movedIds.has(ticket.id)) return
    // Deleted since, or its column was: there is nothing to put back
    if (!columnNow.has(ticket.id) || (!rankOnly && !columnIds.has(columnId))) return

    let position: RestorePosition = {}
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

    const changesColumn = !rankOnly && columnNow.get(ticket.id) !== columnId
    // In its column already, and no ticket to rank it against: nothing to do
    if (!changesColumn && !hasRestorePosition(position)) return

    updates.push({
      ticketId: ticket.id,
      updates: rankOnly
        ? {}
        : {
            columnId,
            // The resolution goes with the column (Done sets it, leaving Done
            // clears it). A ticket that stays in its column keeps the one it has.
            ...(changesColumn && { resolution: ticket.resolution, resolvedAt: ticket.resolvedAt }),
          },
      position,
    })
  })

  return updates
}

/** The placement a restore step stands for: what the server applies for its request. */
export function restorePlacement(
  ticketId: string,
  columnId: string | undefined,
  position: RestorePosition,
): TicketPlacement {
  return {
    ticketIds: [ticketId],
    ...(columnId !== undefined && { columnId }),
    ...position,
  }
}

/**
 * Send restore steps to the server or, in demo mode, store what they changed
 * (`before` is the board before the steps were applied to the store).
 */
export async function persistColumnRestore(
  projectId: string,
  updates: ColumnRestoreUpdate[],
  before: ColumnWithTickets[],
  /** The history side of the requests: tokens to send, answers to keep */
  activity: ActivityExchange = {},
): Promise<void> {
  if (isDemoMode()) {
    const after = useBoardStore.getState().getColumns(projectId)
    for (const { ticketId, columnId, order } of changedPositions(before, after)) {
      demoStorage.updateTicket(projectId, ticketId, { columnId, order })
    }
    for (const { ticketId, updates: fields } of updates) {
      if (!('resolution' in fields)) continue
      demoStorage.updateTicket(projectId, ticketId, {
        resolution: fields.resolution,
        resolvedAt: fields.resolvedAt,
      })
    }
    return
  }

  // One after the other: each request is placed against the result of the last
  for (const { ticketId, updates: fields, position } of updates) {
    const answer = await updateTicketAPI(
      projectId,
      ticketId,
      fields,
      position,
      activity.tokensFor?.(ticketId),
    )
    activity.onAnswer?.(answer)
  }
}

export interface TicketPlaceRestore {
  /** The board as it was just before the tickets were put back */
  boardBefore: ColumnWithTickets[]
  /** Bring the server (or the demo data) to the same state */
  persist: (activity?: ActivityExchange) => Promise<void>
}

/**
 * Undo or redo of a move: put the moved tickets back where `target` had them,
 * on the board as it is now. The store is updated at once, with the same
 * placements `persist()` then sends to the server.
 */
export function restoreTicketPlaces(
  projectId: string,
  target: BoardPlaces,
  moves: ColumnRestoreMove[],
  options: RestoreOptions = {},
): TicketPlaceRestore {
  const board = useBoardStore.getState()
  const boardBefore = copyColumns(board.getColumns(projectId))
  const updates = buildColumnRestoreUpdates(target, boardBefore, moves, options)

  if (updates.length > 0) {
    board.placeTickets(
      projectId,
      updates.map(({ ticketId, updates: fields, position }) =>
        restorePlacement(ticketId, fields.columnId, position),
      ),
    )
    const resolutions = updates.flatMap(({ ticketId, updates: fields }) =>
      'resolution' in fields
        ? [{ ticketId, updates: { resolution: fields.resolution, resolvedAt: fields.resolvedAt } }]
        : [],
    )
    if (resolutions.length > 0) board.updateTickets(projectId, resolutions)
  }

  return {
    boardBefore,
    persist: (activity) => persistColumnRestore(projectId, updates, boardBefore, activity),
  }
}
