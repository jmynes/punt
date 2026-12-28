/**
 * Unified paste tickets action.
 * This module consolidates the paste logic used by context menu and keyboard shortcuts.
 */

import { batchCreateTicketsAPI } from '@/hooks/queries/use-tickets'
import type { TicketCreateNote } from '@/lib/data-provider'
import { formatTicketId } from '@/lib/ticket-format'
import { getEffectiveDuration, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { discardFailedCreates } from './failed-creates'
import { trackPendingCreates } from './pending-creates'
import type { ActionOptions, PasteResult, TicketWithColumn } from './types'

/**
 * Generate a temporary ID for optimistic updates.
 */
function generateTempId(): string {
  return `ticket-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Find tickets from copied IDs in the given columns.
 */
function findTicketsToPaste(copiedIds: string[], columns: ColumnWithTickets[]): TicketWithColumn[] {
  const ticketsToPaste: TicketWithColumn[] = []

  for (const id of copiedIds) {
    for (const column of columns) {
      const ticket = column.tickets.find((t) => t.id === id)
      if (ticket) {
        ticketsToPaste.push({ ticket, columnId: column.id })
        break
      }
    }
  }

  return ticketsToPaste
}

/**
 * Create ticket data for API call from a ticket.
 */
function createTicketData(ticket: TicketWithRelations) {
  return {
    title: ticket.title,
    description: ticket.description,
    type: ticket.type,
    priority: ticket.priority,
    storyPoints: ticket.storyPoints,
    estimate: ticket.estimate,
    startDate: ticket.startDate,
    dueDate: ticket.dueDate,
    environment: ticket.environment,
    affectedVersion: ticket.affectedVersion,
    fixVersion: ticket.fixVersion,
    assigneeId: ticket.assigneeId,
    sprintId: ticket.sprintId,
    parentId: ticket.parentId,
    labels: ticket.labels,
    watchers: ticket.watchers,
  }
}

/**
 * Tell the user what a pasted ticket was created without: an assignee or
 * watchers of the original who are no longer members of the project.
 */
function showPasteNotes(notes: TicketCreateNote[]): void {
  if (notes.length === 0) return
  showToast.warning(
    notes.length === 1
      ? `${notes[0].key} was pasted with changes`
      : `${notes.length} tickets were pasted with changes`,
    {
      description: notes.map(({ key, notes }) => `${key}: pasted ${notes.join(', ')}`).join('. '),
      duration: getEffectiveDuration(10000),
    },
  )
}

export interface PasteTicketsParams {
  /** The project ID to paste tickets into */
  projectId: string
  /** Columns in the project (used to find copied tickets) */
  columns: ColumnWithTickets[]
  /** Optional: IDs of tickets to paste. If not provided, uses selection store's copied IDs */
  copiedIds?: string[]
  /** Optional: action options */
  options?: ActionOptions
  /** Optional: callback when paste completes (for UI cleanup like closing menus) */
  onComplete?: () => void
  /** Optional: whether to open the drawer for single pasted ticket (default: true) */
  openSinglePastedTicket?: boolean
}

/**
 * Paste copied tickets into the project.
 * This is the unified implementation used by both context menu and keyboard shortcuts.
 *
 * Features:
 * - Optimistic updates for immediate UI feedback
 * - API persistence for real projects
 * - Undo/redo support via Ctrl+Z/Ctrl+Y keyboard shortcuts
 * - Selection update to select newly pasted tickets
 */
export function pasteTickets(params: PasteTicketsParams): PasteResult {
  const { projectId, columns, options = {}, onComplete, openSinglePastedTicket = true } = params
  const { toastDuration = 5000 } = options

  // Get copied IDs from selection store if not provided
  const copiedIds = params.copiedIds ?? useSelectionStore.getState().getCopiedIds()
  if (copiedIds.length === 0) {
    return { success: false, newTickets: [], error: 'No tickets to paste' }
  }

  // Find the original tickets
  const ticketsToPaste = findTicketsToPaste(copiedIds, columns)
  if (ticketsToPaste.length === 0) {
    return { success: false, newTickets: [], error: 'Could not find copied tickets' }
  }

  const boardStore = useBoardStore.getState()
  const newTickets: TicketWithColumn[] = []
  let nextNumber = boardStore.getNextTicketNumber(projectId)

  // Create new tickets with temp IDs for optimistic update
  for (const { ticket, columnId } of ticketsToPaste) {
    const newTicket: TicketWithRelations = {
      ...ticket,
      id: generateTempId(),
      number: nextNumber++,
      title: `${ticket.title} (copy)`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    newTickets.push({ ticket: newTicket, columnId })
    // Optimistic add
    boardStore.addTicket(projectId, columnId, newTicket)
  }
  // Show informational toast (undo via Ctrl+Z). It reports the paste before
  // the server has answered: the tickets have no numbers yet, so it names none.
  const pastedToastTitle =
    newTickets.length === 1 ? 'Ticket pasted' : `${newTickets.length} tickets pasted`

  const pastedToastId = showUndoRedoToast('success', {
    title: pastedToastTitle,
    description: 'Saving…',
    duration: toastDuration,
  })

  // Register with undo store
  useUndoStore.getState().pushPaste(projectId, newTickets)
  const pasteEntry = useUndoStore.getState().undoStack.at(-1)

  // Persist to database: one request that saves every ticket or none
  const saved = (async (): Promise<Map<string, TicketWithRelations>> => {
    try {
      const ticketsToCreate = newTickets.map(({ ticket, columnId }) => ({
        tempId: ticket.id,
        columnId,
        ticketData: createTicketData(ticket),
      }))

      const { tickets: serverTickets, notes } = await batchCreateTicketsAPI(
        projectId,
        ticketsToCreate,
      )

      // Replace temp tickets with server tickets
      const currentBoardState = useBoardStore.getState()
      const selectionState = useSelectionStore.getState()

      const undoState = useUndoStore.getState()
      const uiState = useUIStore.getState()
      const savedTickets: TicketWithRelations[] = []
      for (const { ticket: tempTicket, columnId } of newTickets) {
        const serverTicket = serverTickets.get(tempTicket.id)
        if (serverTicket) {
          savedTickets.push(serverTicket)
          currentBoardState.removeTicket(projectId, tempTicket.id)
          currentBoardState.addTicket(projectId, columnId, serverTicket)
          // Update selection if this ticket was selected
          if (selectionState.isSelected(tempTicket.id)) {
            selectionState.toggleTicket(tempTicket.id) // deselect temp
            selectionState.toggleTicket(serverTicket.id) // select server
          }
          // Update the undo store with the server ticket ID
          undoState.updatePastedTicketId(projectId, tempTicket.id, serverTicket)
          // Update active ticket ID if drawer was opened with temp ticket
          if (uiState.activeTicketId === tempTicket.id) {
            uiState.setActiveTicketId(serverTicket.id)
          }
        }
      }

      // The tickets have their numbers now: name them
      showUndoRedoToast('success', {
        id: pastedToastId,
        title: pastedToastTitle,
        description: savedTickets.map(formatTicketId).join(', '),
        duration: toastDuration,
      })
      showPasteNotes(notes)
      return serverTickets
    } catch (error) {
      console.error('Failed to persist pasted tickets:', error)
      // Nothing was saved: take the tickets off the board and say so
      discardFailedCreates({
        projectId,
        tickets: newTickets.map(({ ticket }) => ticket),
        verb: 'pasted',
        error,
        optimisticToastId: pastedToastId,
      })
      // There is nothing to undo. The copied tickets stay on the clipboard,
      // so the paste can simply be repeated.
      if (pasteEntry) {
        useUndoStore.getState().discardEntry(pasteEntry)
      }
      return new Map()
    }
  })()

  // Until the server has answered, the tickets exist only under placeholder
  // ids. An undo or delete in that moment waits for this.
  trackPendingCreates(
    newTickets.map(({ ticket }) => ticket.id),
    saved,
  )

  // Update selection to select newly pasted tickets
  const selectionStore = useSelectionStore.getState()
  selectionStore.clearSelection()
  for (const { ticket } of newTickets) {
    selectionStore.toggleTicket(ticket.id)
  }

  // Open drawer for single ticket paste if setting enabled
  if (newTickets.length === 1 && openSinglePastedTicket) {
    useUIStore.getState().setActiveTicketId(newTickets[0].ticket.id)
  }

  // Call completion callback (e.g., to close menu)
  onComplete?.()

  return { success: true, newTickets }
}
