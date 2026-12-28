/**
 * Resolution and status go together: the client's copy of the server's rule
 * (`resolveResolutionColumnCoupling` in src/lib/ticket-mutations-server.ts).
 *
 * Kept free of stores and requests so that the action layer, the ticket
 * mutation hook and the demo data provider can all use it.
 */

import { isCompletedColumn } from '@/lib/sprint-utils'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

/**
 * What an edit comes to once resolution and status are coupled, the way the
 * server couples them for the same request (`resolveResolutionColumnCoupling`):
 *
 *   - a move to a Done column sets the resolution "Done", a move out of one
 *     clears it;
 *   - a resolution set on a ticket outside Done moves it to the Done column;
 *   - `resolvedAt` follows the resolution.
 *
 * This is what the board shows while the request is on its way, and what the
 * undo entry takes back. It is NOT what is sent: the request carries the
 * user's change alone and the server couples it against the ticket as it is
 * stored, which another session may have moved or resolved since this view
 * was loaded. The store then takes over what the server decided
 * (`applyServerCoupling` in src/lib/actions/ticket-edits.ts). Demo mode has
 * no server: its provider applies this rule to the stored ticket.
 */
export function effectiveTicketChanges(
  ticket: TicketWithRelations,
  changes: Partial<TicketWithRelations>,
  columns: ColumnWithTickets[],
): Partial<TicketWithRelations> {
  const effective = { ...changes }

  // Column change -> auto-couple resolution
  if ('columnId' in effective && effective.columnId) {
    const targetCol = columns.find((c) => c.id === effective.columnId)
    if (targetCol) {
      const targetIsDone = isCompletedColumn(targetCol.name)
      if (targetIsDone && !ticket.resolution && !('resolution' in effective)) {
        effective.resolution = 'Done'
        effective.resolvedAt = new Date()
      } else if (!targetIsDone && ticket.resolution && !('resolution' in effective)) {
        effective.resolution = null
        effective.resolvedAt = null
      }
    }
  }

  // Resolution set without column change -> auto-move to done column
  if ('resolution' in effective && effective.resolution && !('columnId' in effective)) {
    const currentCol = columns.find((c) => c.tickets.some((t) => t.id === ticket.id))
    if (currentCol && !isCompletedColumn(currentCol.name)) {
      const doneCol = columns.find((c) => isCompletedColumn(c.name))
      if (doneCol) {
        effective.columnId = doneCol.id
      }
    }
  }

  // Resolution change -> update resolvedAt
  if ('resolution' in effective) {
    if (effective.resolution && !ticket.resolution) {
      effective.resolvedAt = effective.resolvedAt ?? new Date()
    } else if (effective.resolution === null && ticket.resolution) {
      effective.resolvedAt = null
    }
  }

  return effective
}
