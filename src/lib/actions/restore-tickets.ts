/**
 * Undo and redo steps that delete tickets or bring them back: undo and redo of
 * a delete, of a paste and of a create. Called by the Ctrl+Z / Ctrl+Y handlers.
 *
 * A ticket that was deleted comes back as itself, with everything it had.
 * The server answers every delete with an undo token: the deleted ticket and
 * all that was deleted with it, signed by the server. Bringing the ticket back
 * means handing that token back (`restoreTicketsAPI`); the client never sends
 * ticket data to restore. Each step that deletes keeps the tokens in the entry
 * it leaves on the other stack, for the step that restores.
 *
 * Each step changes the board at once and then asks the server. A restore is
 * one request that restores all of its tickets or none. If the server refuses,
 * the tickets are taken off the board again and the user is told; when trying
 * again could work, the undo/redo entry goes back where it was, and when it
 * never can (undo-failure.ts) the entry is dropped and the message says so.
 *
 * Every function returns a promise that settles when the server work is done
 * and never rejects. The caller holds the undo store's processing lock until
 * then: the next undo or redo must see the outcome of this one.
 */

import type { QueryClient } from '@tanstack/react-query'
import { activityKeys } from '@/hooks/queries/use-activity'
import { attachmentKeys } from '@/hooks/queries/use-attachments'
import { commentKeys } from '@/hooks/queries/use-comments'
import { ticketLinkKeys } from '@/hooks/queries/use-ticket-links'
import {
  batchDeleteTicketsAPI,
  type RestoredTicketsResult,
  restoreTicketsAPI,
  ticketKeys,
} from '@/hooks/queries/use-tickets'
import type { TicketRestoreNote } from '@/lib/data-provider'
import { statusOfError } from '@/lib/http-error'
import { formatTicketId } from '@/lib/ticket-format'
import { getEffectiveDuration, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'
import { discardFailedCreates } from './failed-creates'
import { withSavedTickets } from './pending-creates'
import type { DeletedTicketWithToken, TicketWithColumn } from './types'
import { canRetry, failureVerdict, type UndoDirection } from './undo-failure'

/** Swap the rows shown while the request was in flight for the saved tickets. */
function showSavedTickets(
  projectId: string,
  shown: TicketWithColumn[],
  saved: Map<string, TicketWithRelations>,
): void {
  const boardState = useBoardStore.getState()
  for (const { ticket, columnId } of shown) {
    const serverTicket = saved.get(ticket.id)
    if (serverTicket) {
      boardState.removeTicket(projectId, ticket.id)
      // The server's column: it differs when the ticket's own column is gone
      boardState.addTicket(projectId, serverTicket.columnId || columnId, serverTicket)
    }
  }
}

/** Tell the user what a restored ticket came back without. */
function showRestoreNotes(notes: TicketRestoreNote[]): void {
  if (notes.length === 0) return
  showToast.warning(
    notes.length === 1
      ? `${notes[0].key} was restored with changes`
      : `${notes.length} tickets were restored with changes`,
    {
      description: notes.map(({ key, notes }) => `${key}: restored ${notes.join(', ')}`).join('. '),
      duration: getEffectiveDuration(10000),
    },
  )
}

/**
 * Restored tickets come back with their comments, attachments, links and
 * history, and their subtasks attached again: drop what was cached about them.
 */
function refreshRestoredTickets(
  queryClient: QueryClient | undefined,
  projectId: string,
  ticketIds: string[],
): void {
  if (!queryClient) return
  for (const ticketId of ticketIds) {
    queryClient.invalidateQueries({ queryKey: activityKeys.forTicket(projectId, ticketId) })
    queryClient.invalidateQueries({ queryKey: commentKeys.forTicket(projectId, ticketId) })
    queryClient.invalidateQueries({ queryKey: attachmentKeys.forTicket(projectId, ticketId) })
    queryClient.invalidateQueries({ queryKey: ticketLinkKeys.byTicket(projectId, ticketId) })
  }
  queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
}

interface RestoreParams {
  projectId: string
  /** The tickets to bring back, as they were when they were deleted */
  tickets: DeletedTicketWithToken[]
  /** What the tickets are being, for the messages: "restored", "pasted" */
  verb: string
  /** The toast that announces the step as done */
  toast: { title: string; duration: number }
  /** Which key this step belongs to: what the message of a failure names */
  direction: UndoDirection
  queryClient?: QueryClient
}

type RestoreOutcome =
  /** The tickets are back; `tickets` are the saved ones, in the order given */
  | { status: 'restored'; tickets: TicketWithColumn[] }
  /** Nothing was restored. `retriable`: the same step could work if tried again */
  | { status: 'failed'; retriable: boolean }

/**
 * Bring deleted tickets back: show them at once, restore them on the server
 * from their undo tokens, and settle the board on the outcome.
 */
async function restoreDeletedTickets(params: RestoreParams): Promise<RestoreOutcome> {
  const { projectId, tickets, verb, direction, queryClient } = params

  // A delete the server gave no token for cannot be undone
  const restorable = tickets.filter((t) => typeof t.undoToken === 'string')
  if (restorable.length === 0) {
    showToast.error(
      tickets.length === 1 ? `Ticket cannot be ${verb}` : `Tickets cannot be ${verb}`,
      { description: 'The server kept nothing to bring them back from.' },
    )
    return { status: 'failed', retriable: false }
  }

  // Show the tickets optimistically
  const { addTicket } = useBoardStore.getState()
  for (const { ticket, columnId } of restorable) {
    addTicket(projectId, columnId, ticket)
  }

  // The toast reports the step before the server has answered
  const toastId = showUndoRedoToast('success', {
    title: params.toast.title,
    description: restorable.map(({ ticket }) => formatTicketId(ticket)).join(', '),
    duration: params.toast.duration,
  })

  let restored: RestoredTicketsResult
  try {
    restored = await restoreTicketsAPI(
      projectId,
      restorable.map((t) => t.undoToken as string),
    )
  } catch (err) {
    console.error(`Failed to bring tickets back (${verb}):`, err)
    const retriable = canRetry(err)
    // Nothing was restored: the tickets are still deleted
    discardFailedCreates({
      projectId,
      tickets: restorable.map(({ ticket }) => ticket),
      verb,
      error: err,
      optimisticToastId: toastId,
      retryHint: failureVerdict(retriable, direction),
    })
    return { status: 'failed', retriable }
  }

  showSavedTickets(projectId, restorable, restored.tickets)
  showRestoreNotes(restored.notes)
  if (restorable.length < tickets.length) {
    const lost = tickets.length - restorable.length
    showToast.error(
      lost === 1 ? `1 ticket cannot be ${verb}` : `${lost} tickets cannot be ${verb}`,
      { description: 'The server kept nothing to bring them back from.' },
    )
  }
  refreshRestoredTickets(
    queryClient,
    projectId,
    restorable.map(({ ticket }) => ticket.id),
  )

  return {
    status: 'restored',
    tickets: restorable.map(({ ticket, columnId }) => {
      const saved = restored.tickets.get(ticket.id)
      return saved ? { ticket: saved, columnId: saved.columnId || columnId } : { ticket, columnId }
    }),
  }
}

interface RemoveParams {
  projectId: string
  tickets: TicketWithColumn[]
  /** Which key this step belongs to: what the message of a failure names */
  direction: UndoDirection
}

interface RemoveOutcome {
  /**
   * The tickets that are gone, each with the undo token of its delete (null
   * for a ticket somebody else had deleted already: there is no token of ours)
   */
  deleted: DeletedTicketWithToken[]
  /**
   * The tickets the server did not delete and that can be tried again: they
   * are back on the board, and the step is still to be done for them
   */
  kept: TicketWithColumn[]
}

/**
 * Delete tickets again (undo of a paste or create, redo of a delete): take
 * them off the board at once, delete them on the server, and keep the undo
 * tokens for the step that brings them back.
 *
 * A ticket the server refuses to delete for good (the user may no longer
 * delete it) is shown again and left out of `kept`: asking again gets the same
 * answer.
 */
async function removeTickets({
  projectId,
  tickets,
  direction,
}: RemoveParams): Promise<RemoveOutcome> {
  const boardState = useBoardStore.getState()
  for (const { ticket } of tickets) {
    boardState.removeTicket(projectId, ticket.id)
  }

  // Close the drawer if it shows one of the tickets
  const ids = new Set(tickets.map(({ ticket }) => ticket.id))
  const activeId = useUIStore.getState().activeTicketId
  if (activeId && ids.has(activeId)) {
    useUIStore.getState().setActiveTicketId(null)
  }
  useSelectionStore.getState().clearSelection()

  const { failed, undoTokens, errors } = await batchDeleteTicketsAPI(projectId, [...ids])

  // Gone already (deleted in another tab or by somebody else): deleted, not by us
  const goneIds = new Set(failed.filter((id) => statusOfError(errors.get(id)) === 404))
  const failedIds = new Set(failed.filter((id) => !goneIds.has(id)))
  const stillThere = tickets.filter(({ ticket }) => failedIds.has(ticket.id))
  for (const { ticket, columnId } of stillThere) {
    boardState.addTicket(projectId, columnId, ticket)
  }
  const kept = stillThere.filter(({ ticket }) => canRetry(errors.get(ticket.id)))
  for (const [retryable, group] of [
    [true, kept],
    [false, stillThere.filter((t) => !kept.includes(t))],
  ] as const) {
    if (group.length === 0) continue
    showToast.error(
      group.length === 1
        ? 'Ticket could not be removed'
        : `${group.length} tickets could not be removed`,
      {
        description: `${group.map(({ ticket }) => formatTicketId(ticket)).join(', ')}. ${failureVerdict(retryable, direction)}`,
      },
    )
  }

  return {
    deleted: tickets
      .filter(({ ticket }) => !failedIds.has(ticket.id))
      .map(({ ticket, columnId }) => ({
        ticket,
        columnId,
        undoToken: undoTokens.get(ticket.id) ?? null,
      })),
    kept,
  }
}

/**
 * Undo a delete: restore the deleted tickets under their original ids and
 * numbers, with their comments, attachments, links, watchers and history.
 *
 * @param entry The delete entry, already taken off the undo stack
 */
export async function undoDeleteTickets(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<void> {
  if (entry.action.type !== 'delete') return
  const { projectId } = entry
  const deleted = entry.action.tickets

  const deletedIds = new Set(deleted.map(({ ticket }) => ticket.id))
  const activeId = useUIStore.getState().activeTicketId
  if (activeId && deletedIds.has(activeId)) {
    useUIStore.getState().setActiveTicketId(null)
  }
  useSelectionStore.getState().clearSelection()

  const outcome = await restoreDeletedTickets({
    projectId,
    tickets: deleted,
    verb: 'restored',
    toast: {
      title: deleted.length === 1 ? 'Ticket restored' : `${deleted.length} tickets restored`,
      duration: 3000,
    },
    direction: 'undo',
    queryClient,
  })

  if (outcome.status === 'restored') {
    // Redo deletes them again
    useUndoStore.getState().pushRedo({
      ...entry,
      action: { type: 'delete', tickets: outcome.tickets },
    })
  } else if (outcome.retriable) {
    // The tickets are still deleted, and the delete is still the action to undo
    useUndoStore.getState().pushUndo(entry)
  }
}

/**
 * Redo a delete: delete the restored tickets again.
 *
 * @param entry The delete entry, already taken off the redo stack
 */
export async function redoDeleteTickets(entry: UndoEntry): Promise<void> {
  if (entry.action.type !== 'delete') return
  const { projectId } = entry

  // Only the tickets that are still there. A restored ticket keeps its id, so
  // the entry names exactly the tickets that came back.
  const onBoard = new Map(
    useBoardStore
      .getState()
      .getColumns(projectId)
      .flatMap((column) => column.tickets.map((ticket) => [ticket.id, ticket] as const)),
  )
  const tickets = entry.action.tickets.flatMap(({ ticket, columnId }) => {
    const current = onBoard.get(ticket.id)
    return current ? [{ ticket: current, columnId }] : []
  })

  const { deleted, kept } = await removeTickets({ projectId, tickets, direction: 'redo' })

  if (deleted.length > 0) {
    showUndoRedoToast('error', {
      title: deleted.length === 1 ? 'Ticket deleted' : `${deleted.length} tickets deleted`,
      description: deleted.map(({ ticket }) => formatTicketId(ticket)).join(', '),
      duration: getEffectiveDuration(5000),
    })
    // The fresh tokens: undo restores the tickets as they were deleted now
    useUndoStore.getState().pushDeletedBatch(projectId, deleted, true)
  }
  if (kept.length > 0) {
    // Still there, so deleting them is still the action to redo
    useUndoStore.getState().pushRedo({ ...entry, action: { type: 'delete', tickets: kept } })
  }
}

/**
 * Undo a paste: delete the pasted tickets.
 *
 * A paste shows its tickets before the server has saved them. Undone in that
 * moment, this waits for the server's answer and deletes the saved tickets;
 * skipping the placeholders would leave the tickets to be created anyway.
 *
 * @param entry The paste entry, already taken off the undo stack
 */
export async function undoPasteTickets(entry: UndoEntry): Promise<void> {
  if (entry.action.type !== 'paste') return
  const { projectId } = entry

  // Wait for a paste that is still being saved. If it failed there is nothing
  // to undo: the paste took its tickets back and reported the failure.
  const pasted = await withSavedTickets(entry.action.tickets)
  if (pasted.length === 0) return

  const { deleted, kept } = await removeTickets({ projectId, tickets: pasted, direction: 'undo' })

  if (deleted.length > 0) {
    // Redo brings them back from the tokens
    useUndoStore.getState().pushRedo({ ...entry, action: { type: 'paste', tickets: deleted } })
    showUndoRedoToast('success', {
      title: deleted.length === 1 ? 'Paste undone' : `${deleted.length} pastes undone`,
      description: deleted.map(({ ticket }) => formatTicketId(ticket)).join(', '),
      duration: 3000,
    })
  }
  if (kept.length > 0) {
    // Still there, so the paste is still the action to undo
    useUndoStore.getState().pushUndo({ ...entry, action: { type: 'paste', tickets: kept } })
  }
}

/**
 * Redo a paste: bring the pasted tickets back as they were when the paste was
 * undone, under the ids and numbers they had.
 *
 * @param entry The paste entry, already taken off the redo stack
 */
export async function redoPasteTickets(entry: UndoEntry, queryClient?: QueryClient): Promise<void> {
  if (entry.action.type !== 'paste') return
  const { projectId } = entry
  const pasted = entry.action.tickets

  const outcome = await restoreDeletedTickets({
    projectId,
    tickets: pasted,
    verb: 'pasted',
    toast: {
      title: pasted.length === 1 ? 'Ticket pasted' : `${pasted.length} tickets pasted`,
      duration: getEffectiveDuration(5000),
    },
    direction: 'redo',
    queryClient,
  })

  if (outcome.status === 'restored') {
    useUndoStore.getState().pushPaste(projectId, outcome.tickets, true)
  } else if (outcome.retriable) {
    // Nothing was pasted: the paste is still the action to redo
    useUndoStore.getState().pushRedo(entry)
  }
}

/**
 * Undo a ticket creation: delete the ticket.
 *
 * @param entry The ticketCreate entry, already taken off the undo stack
 */
export async function undoTicketCreate(entry: UndoEntry): Promise<void> {
  if (entry.action.type !== 'ticketCreate') return
  const { projectId } = entry
  const { columnId } = entry.action

  // A ticket that is still being created is deleted once it has been saved
  const [created] = await withSavedTickets([{ ticket: entry.action.ticket, columnId }])
  if (!created) return

  const { deleted, kept } = await removeTickets({
    projectId,
    tickets: [created],
    direction: 'undo',
  })

  if (deleted.length > 0) {
    const [{ ticket, undoToken }] = deleted
    // Redo brings it back from the token
    useUndoStore
      .getState()
      .pushRedo({ ...entry, action: { type: 'ticketCreate', ticket, columnId, undoToken } })
    showUndoRedoToast('success', {
      title: 'Ticket creation undone',
      description: formatTicketId(ticket),
      duration: 3000,
    })
  } else if (kept.length > 0) {
    // Still there, so the creation is still the action to undo
    useUndoStore.getState().pushUndo(entry)
  }
}

/**
 * Redo a ticket creation: bring the ticket back as it was when the creation
 * was undone, under the id and number it was created with.
 *
 * @param entry The ticketCreate entry, already taken off the redo stack
 */
export async function redoTicketCreate(entry: UndoEntry, queryClient?: QueryClient): Promise<void> {
  if (entry.action.type !== 'ticketCreate') return
  const { projectId } = entry
  const { ticket, columnId, undoToken } = entry.action

  const outcome = await restoreDeletedTickets({
    projectId,
    tickets: [{ ticket, columnId, undoToken }],
    verb: 'created',
    toast: { title: 'Ticket created', duration: getEffectiveDuration(5000) },
    direction: 'redo',
    queryClient,
  })

  if (outcome.status === 'restored') {
    const [restored] = outcome.tickets
    useUndoStore.getState().pushTicketCreate(projectId, restored.ticket, restored.columnId, true)
  } else if (outcome.retriable) {
    // Nothing was created: the creation is still the action to redo
    useUndoStore.getState().pushRedo(entry)
  }
}
