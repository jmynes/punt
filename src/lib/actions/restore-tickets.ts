/**
 * Undo and redo steps that bring tickets back: undo of a delete, redo of a
 * paste and redo of a create. Called by the Ctrl+Z / Ctrl+Y handlers.
 *
 * A ticket that was deleted comes back as itself. It is restored under the id
 * and number it had, so its key (PUNT-123) names the same ticket before and
 * after, and anything that refers to it by id still does.
 *
 * Each step shows its tickets at once, then saves them with one request that
 * saves all of them or none. If the server refuses, the tickets are taken off
 * the board again, the user is told, and the undo/redo entry goes back where
 * it was so the step can be tried again.
 *
 * Every function returns a promise that settles when the server work is done
 * and never rejects. The caller holds the undo store's processing lock until
 * then: the next undo or redo must see the outcome of this one.
 */

import type { QueryClient } from '@tanstack/react-query'
import { activityKeys } from '@/hooks/queries/use-activity'
import { type BatchCreateTicket, batchCreateTicketsAPI } from '@/hooks/queries/use-tickets'
import { formatTicketId } from '@/lib/ticket-format'
import { getEffectiveDuration } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'
import { restoreAttachments, restoreCommentsAndLinks } from './delete-tickets'
import { discardFailedCreates } from './failed-creates'

/**
 * Whether a ticket was only ever shown optimistically (a paste the server had
 * not saved yet). It has no id or number of its own to come back under.
 */
function isUnsavedTicket(ticket: TicketWithRelations): boolean {
  return ticket.id.startsWith('ticket-')
}

function generateTempId(): string {
  return `ticket-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

/** The request item that brings a ticket back, or creates it if it never existed. */
function toBatchItem(ticket: TicketWithRelations, columnId: string): BatchCreateTicket {
  return {
    tempId: ticket.id,
    columnId,
    ticketData: ticket,
    restore: isUnsavedTicket(ticket) ? undefined : { id: ticket.id, number: ticket.number },
  }
}

/** Swap the rows shown while the request was in flight for the saved tickets. */
function showSavedTickets(
  projectId: string,
  shown: Array<{ ticket: TicketWithRelations; columnId: string }>,
  saved: Map<string, TicketWithRelations>,
): void {
  const boardState = useBoardStore.getState()
  for (const { ticket, columnId } of shown) {
    const serverTicket = saved.get(ticket.id)
    if (serverTicket) {
      boardState.removeTicket(projectId, ticket.id)
      boardState.addTicket(projectId, columnId, serverTicket)
    }
  }
}

/**
 * Undo a delete: restore the deleted tickets under their original ids and
 * numbers, with their attachments, comments, links and activity.
 *
 * @param entry The delete entry, already taken off the undo stack
 */
export async function undoDeleteTickets(entry: UndoEntry, queryClient: QueryClient): Promise<void> {
  if (entry.action.type !== 'delete') return
  const { projectId } = entry
  const deleted = entry.action.tickets

  // Restore all deleted tickets optimistically
  const { addTicket } = useBoardStore.getState()
  for (const { ticket, columnId } of deleted) {
    addTicket(projectId, columnId, ticket)
  }
  const deletedIds = new Set(deleted.map(({ ticket }) => ticket.id))
  const activeId = useUIStore.getState().activeTicketId
  if (activeId && deletedIds.has(activeId)) {
    useUIStore.getState().setActiveTicketId(null)
  }
  useSelectionStore.getState().clearSelection()
  useUndoStore.getState().pushRedo(entry)

  // The toast reports the restore before the server has answered
  const ticketKeys = deleted.map(({ ticket }) => formatTicketId(ticket))
  const restoredToastId = showUndoRedoToast('success', {
    title: deleted.length === 1 ? 'Ticket restored' : `${deleted.length} tickets restored`,
    description: ticketKeys.join(', '),
    duration: 3000,
  })

  // Recreate tickets in database
  let serverTickets: Map<string, TicketWithRelations>
  try {
    serverTickets = await batchCreateTicketsAPI(
      projectId,
      deleted.map(({ ticket, columnId }) => toBatchItem(ticket, columnId)),
    )
  } catch (err) {
    console.error('Failed to restore tickets:', err)
    // Nothing was restored: the tickets are still deleted, and the delete is
    // still the action to undo
    discardFailedCreates({
      projectId,
      tickets: deleted.map(({ ticket }) => ticket),
      verb: 'restored',
      error: err,
      optimisticToastId: restoredToastId,
      retryHint: 'Press Ctrl+Z to try again.',
    })
    const undoState = useUndoStore.getState()
    undoState.discardEntry(entry)
    undoState.pushUndo(entry)
    return
  }

  showSavedTickets(projectId, deleted, serverTickets)

  // Restore attachments, comments, links, and activities. Every ticket exists
  // again by now, so links between two restored tickets can be recreated.
  for (const { ticket, restoreData } of deleted) {
    const serverTicket = serverTickets.get(ticket.id)
    if (!serverTicket) continue
    try {
      // Extract activity IDs from server response to delete before restoring originals
      const activityIdsToDelete =
        (serverTicket as TicketWithRelations & { _activity?: { activityIds?: string[] } })._activity
          ?.activityIds ?? []
      await restoreAttachments(projectId, serverTicket.id, ticket.attachments)
      await restoreCommentsAndLinks(projectId, serverTicket.id, restoreData, activityIdsToDelete)
      // Invalidate activity cache to show restored activities
      queryClient.invalidateQueries({
        queryKey: activityKeys.forTicket(projectId, serverTicket.id),
      })
    } catch (err) {
      console.error('Failed to restore ticket details:', err)
    }
  }
}

/**
 * Redo a paste: bring the pasted tickets back. Tickets the server had saved
 * return under the ids and numbers they had; a paste that was never saved is
 * created anew.
 *
 * @param entry The paste entry, already taken off the redo stack
 */
export async function redoPasteTickets(entry: UndoEntry): Promise<void> {
  if (entry.action.type !== 'paste') return
  const { projectId } = entry

  const redoTickets = entry.action.tickets.map(({ ticket, columnId }) => ({
    // A ticket that was never saved gets a fresh temp ID
    ticket: isUnsavedTicket(ticket) ? { ...ticket, id: generateTempId() } : ticket,
    columnId,
  }))
  const { addTicket } = useBoardStore.getState()
  for (const { ticket, columnId } of redoTickets) {
    addTicket(projectId, columnId, ticket)
  }

  // The toast reports the paste before the server has answered
  const ticketKeys = redoTickets.map(({ ticket }) => formatTicketId(ticket))
  const pastedToastId = showUndoRedoToast('success', {
    title: redoTickets.length === 1 ? 'Ticket pasted' : `${redoTickets.length} tickets pasted`,
    description: ticketKeys.join(', '),
    duration: getEffectiveDuration(5000),
  })
  useUndoStore.getState().pushPaste(projectId, redoTickets, true)
  const pasteEntry = useUndoStore.getState().undoStack.at(-1)

  // Persist to database
  let serverTickets: Map<string, TicketWithRelations>
  try {
    serverTickets = await batchCreateTicketsAPI(
      projectId,
      redoTickets.map(({ ticket, columnId }) => toBatchItem(ticket, columnId)),
    )
  } catch (err) {
    console.error('Failed to persist pasted tickets on redo:', err)
    // Nothing was pasted: the paste is still the action to redo
    discardFailedCreates({
      projectId,
      tickets: redoTickets.map(({ ticket }) => ticket),
      verb: 'pasted',
      error: err,
      optimisticToastId: pastedToastId,
      retryHint: 'Press Ctrl+Y to try again.',
    })
    const undoState = useUndoStore.getState()
    if (pasteEntry) undoState.discardEntry(pasteEntry)
    undoState.pushRedo(entry)
    return
  }

  showSavedTickets(projectId, redoTickets, serverTickets)
  const undoState = useUndoStore.getState()
  for (const { ticket } of redoTickets) {
    const serverTicket = serverTickets.get(ticket.id)
    if (serverTicket) {
      undoState.updatePastedTicketId(projectId, ticket.id, serverTicket)
    }
  }
}

/**
 * Redo a ticket creation: bring the ticket back under the id and number it
 * was created with.
 *
 * @param entry The ticketCreate entry, already taken off the redo stack
 */
export async function redoTicketCreate(entry: UndoEntry): Promise<void> {
  if (entry.action.type !== 'ticketCreate') return
  const { projectId } = entry
  const { ticket, columnId } = entry.action

  // Redo ticket creation = add the ticket back
  useBoardStore.getState().addTicket(projectId, columnId, ticket)

  // The toast reports the creation before the server has answered
  const createdToastId = showUndoRedoToast('success', {
    title: 'Ticket created',
    description: formatTicketId(ticket),
    duration: getEffectiveDuration(5000),
  })
  useUndoStore.getState().pushTicketCreate(projectId, ticket, columnId, true)
  const createEntry = useUndoStore.getState().undoStack.at(-1)

  // Re-create on server
  let serverTicket: TicketWithRelations | undefined
  try {
    const serverTickets = await batchCreateTicketsAPI(projectId, [toBatchItem(ticket, columnId)])
    serverTicket = serverTickets.get(ticket.id)
  } catch (err) {
    console.error('Failed to recreate ticket on redo:', err)
    // Nothing was created: the creation is still the action to redo
    discardFailedCreates({
      projectId,
      tickets: [ticket],
      verb: 'created',
      error: err,
      optimisticToastId: createdToastId,
      retryHint: 'Press Ctrl+Y to try again.',
    })
    const undoState = useUndoStore.getState()
    if (createEntry) undoState.discardEntry(createEntry)
    undoState.pushRedo(entry)
    return
  }

  if (serverTicket) {
    showSavedTickets(projectId, [{ ticket, columnId }], new Map([[ticket.id, serverTicket]]))
    useUndoStore.getState().updateTicketCreateEntry(ticket.id, serverTicket)
  }
}
