/**
 * Unified delete tickets action.
 * This module consolidates the delete logic used by context menu and keyboard shortcuts.
 */

import type { QueryClient } from '@tanstack/react-query'
import { batchDeleteTicketsAPI } from '@/hooks/queries/use-tickets'
import { formatTicketId } from '@/lib/ticket-format'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import { withSavedTickets } from './pending-creates'
import type { ActionOptions, DeletedTicketWithToken, DeleteResult, TicketWithColumn } from './types'

export interface DeleteTicketsParams {
  /** The project ID to delete tickets from */
  projectId: string
  /** Tickets to delete with their column IDs */
  tickets: TicketWithColumn[]
  /** Optional: query client for cache invalidation */
  queryClient?: QueryClient
  /** Optional: action options */
  options?: ActionOptions
  /** Optional: callback when delete completes (for UI cleanup like closing dialogs) */
  onComplete?: () => void
}

/**
 * Delete tickets from the project.
 * This is the unified implementation used by both context menu and keyboard shortcuts.
 *
 * Features:
 * - Optimistic updates for immediate UI feedback
 * - API persistence with rollback of the tickets that could not be deleted
 * - Undo/redo support via Ctrl+Z/Ctrl+Y keyboard shortcuts
 * - Selection clearing after delete
 *
 * Undo needs nothing collected beforehand: the server answers each delete with
 * an undo token that holds the ticket and everything deleted with it (comments,
 * links, attachments, history), and restores from that token alone.
 *
 * The undo/redo lock is held until the server has answered. The undo entry
 * only exists once the tokens are in, so a Ctrl+Z pressed in between must not
 * run: it would undo whatever came before the delete.
 */
export async function deleteTickets(params: DeleteTicketsParams): Promise<DeleteResult> {
  const { projectId, options = {}, onComplete } = params
  const { toastDuration = 5000 } = options

  if (params.tickets.length === 0) {
    return { success: false, deletedTickets: [], error: 'No tickets to delete' }
  }

  const boardStore = useBoardStore.getState()
  const holdsLock = useUndoStore.getState().tryStartProcessing()

  try {
    // Optimistic delete - remove from UI immediately
    for (const { ticket } of params.tickets) {
      boardStore.removeTicket(projectId, ticket.id)
    }

    // Clear selection (delete always clears since tickets are removed)
    useSelectionStore.getState().clearSelection()

    // A ticket that is still being created (just pasted) has no id on the
    // server yet: wait for it, then delete the saved ticket. One whose create
    // failed is already gone.
    const tickets = await withSavedTickets(params.tickets)
    for (const { ticket } of tickets) {
      boardStore.removeTicket(projectId, ticket.id)
    }

    const { failed, undoTokens } = await batchDeleteTicketsAPI(
      projectId,
      tickets.map(({ ticket }) => ticket.id),
    )

    // Rollback the tickets the server did not delete
    const failedIds = new Set(failed)
    for (const { ticket, columnId } of tickets) {
      if (failedIds.has(ticket.id)) {
        boardStore.addTicket(projectId, columnId, ticket)
      }
    }
    const deleted: DeletedTicketWithToken[] = tickets
      .filter(({ ticket }) => !failedIds.has(ticket.id))
      .map(({ ticket, columnId }) => ({
        ticket,
        columnId,
        undoToken: undoTokens.get(ticket.id) ?? null,
      }))

    if (failed.length > 0) {
      showToast.error(
        failed.length === tickets.length
          ? 'Failed to delete ticket(s)'
          : `${failed.length} of ${tickets.length} tickets could not be deleted`,
      )
    }
    if (deleted.length === 0) {
      onComplete?.()
      return {
        success: false,
        deletedTickets: [],
        error: tickets.length === 0 ? 'No tickets to delete' : 'API error',
      }
    }

    // Format ticket IDs for notification
    const ticketKeys = deleted.map(({ ticket }) => formatTicketId(ticket))

    // Show informational toast (undo via Ctrl+Z)
    showUndoRedoToast('error', {
      title: deleted.length === 1 ? 'Ticket deleted' : `${deleted.length} tickets deleted`,
      description: ticketKeys.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: toastDuration,
    })

    // Push to undo stack with the tokens that bring the tickets back
    useUndoStore.getState().pushDeletedBatch(projectId, deleted)

    // Call completion callback (e.g., to close dialog)
    onComplete?.()

    return {
      success: true,
      deletedTickets: deleted.map(({ ticket, columnId }) => ({ ticket, columnId })),
    }
  } finally {
    if (holdsLock) useUndoStore.getState().setProcessing(false)
  }
}

/**
 * Prepare tickets for deletion from selected IDs.
 * This is a helper function to find tickets from selection.
 */
export function prepareTicketsForDelete(
  selectedIds: string[],
  columns: ColumnWithTickets[],
): TicketWithColumn[] {
  const tickets: TicketWithColumn[] = []

  for (const column of columns) {
    for (const ticket of column.tickets) {
      if (selectedIds.includes(ticket.id)) {
        tickets.push({ ticket, columnId: column.id })
      }
    }
  }

  return tickets
}
