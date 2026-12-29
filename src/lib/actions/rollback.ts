/**
 * Taking a failed action back.
 *
 * An action shows its result on the board before the server has answered.
 * When the server refuses, the board must stop showing it. Putting the whole
 * board back as it was before the action would also wipe everything that
 * arrived in between: another session's move (delivered by the event stream)
 * or the user's next action. So only what the failed action changed goes
 * back, on the board as it is NOW, and only where the board still shows what
 * the action put there:
 *
 * - an edit: each field it set returns to its previous value if the ticket
 *   still has the value the edit gave it. A field changed again since (by a
 *   refetch, another session, the next edit) is left alone. An edit that
 *   moved the ticket to another column returns it next to the ticket it sat
 *   by, as undo does (ticket-edits.ts).
 * - a move or reorder: each ticket it placed returns next to the ticket it
 *   sat by (column-restore.ts) if it is still exactly where the action put
 *   it. A ticket moved again since, or already back (a refetch showed what is
 *   stored), is left alone.
 *
 * Nothing is sent to the server: the server never had the change.
 */

import {
  boardPlaces,
  buildColumnRestoreUpdates,
  type RestoreOptions,
  restorePlacement,
} from '@/lib/actions/column-restore'
import {
  applyEditRestoreSteps,
  buildEditRestoreSteps,
  type EditedTicket,
  editedFields,
  sameValue,
} from '@/lib/actions/ticket-edits'
import type { BoardPlaces } from '@/lib/actions/types'
import { useBoardStore } from '@/stores/board-store'
import type { TicketWithRelations } from '@/types'

function ticketsOnBoard(projectId: string): Map<string, TicketWithRelations> {
  return new Map(
    useBoardStore
      .getState()
      .getColumns(projectId)
      .flatMap((column) => column.tickets.map((ticket) => [ticket.id, ticket] as const)),
  )
}

/**
 * Take failed edits back: the fields each edit set, where the board still
 * shows the edited value.
 *
 * @param placesBefore the board before the edits, if one of them moved a
 *        ticket to another column (`placesForEdits`)
 */
export function rollbackEdits(
  projectId: string,
  edits: ReadonlyArray<EditedTicket>,
  placesBefore?: BoardPlaces,
): void {
  const shown = ticketsOnBoard(projectId)
  const stillShown: EditedTicket[] = []
  for (const { ticketId, before, after } of edits) {
    const current = shown.get(ticketId)
    if (!current) continue
    const now = current as unknown as Record<string, unknown>
    // The ticket as it is now, and as it is now without this edit
    const without: Record<string, unknown> = { ...now }
    const { undo, redo } = editedFields(before, after)
    for (const [field, edited] of Object.entries(redo)) {
      if (sameValue(now[field], edited)) {
        without[field] = (undo as Record<string, unknown>)[field]
      }
    }
    stillShown.push({
      ticketId,
      before: without as unknown as TicketWithRelations,
      after: current,
    })
  }
  if (stillShown.length === 0) return

  const board = useBoardStore.getState().getColumns(projectId)
  applyEditRestoreSteps(
    projectId,
    buildEditRestoreSteps(stillShown, 'undo', boardPlaces(board), placesBefore),
  )
}

/**
 * Take a failed move or reorder back: the tickets it placed return to where
 * `placesBefore` had them, if they are still where `placesAfter` put them.
 */
export function rollbackPlaces(
  projectId: string,
  placesBefore: BoardPlaces,
  placesAfter: BoardPlaces,
  ticketIds: string[],
  options: RestoreOptions = {},
): void {
  const placed = new Map<string, { columnId: string; order: number }>()
  for (const column of placesAfter) {
    for (const ticket of column.tickets) {
      placed.set(ticket.id, { columnId: column.id, order: ticket.order })
    }
  }
  const shown = ticketsOnBoard(projectId)
  const untouched = ticketIds.filter((id) => {
    const now = shown.get(id)
    const then = placed.get(id)
    return now && then && now.columnId === then.columnId && now.order === then.order
  })
  if (untouched.length === 0) return

  const board = useBoardStore.getState()
  const updates = buildColumnRestoreUpdates(
    placesBefore,
    boardPlaces(board.getColumns(projectId)),
    untouched.map((ticketId) => ({ ticketId })),
    options,
  )
  if (updates.length === 0) return

  board.placeTickets(
    projectId,
    updates.map(({ ticketId, updates: fields, position }) =>
      restorePlacement(ticketId, fields.columnId, position),
    ),
  )
  // The resolution a ticket showed in the column it returns to
  const resolutions = updates.flatMap(({ ticketId, updates: fields }) =>
    'resolution' in fields
      ? [{ ticketId, updates: { resolution: fields.resolution, resolvedAt: fields.resolvedAt } }]
      : [],
  )
  if (resolutions.length > 0) board.updateTickets(projectId, resolutions)
}
