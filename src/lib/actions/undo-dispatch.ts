/**
 * Ctrl+Z and Ctrl+Y: take the top entry off its stack and carry it out.
 *
 * One undo or redo runs at a time. The undo store's lock is taken before the
 * entry is popped and held until the server has answered, for every kind of
 * entry: a second key press while a request is on its way is ignored. Without
 * that, two fast presses apply two steps whose requests can reach the server
 * in either order, and a step that fails puts its entry back on top of one
 * that was popped after it.
 *
 * A step that fails keeps or drops its entry and tells the user
 * (undo-failure.ts); the modules called here see to that.
 */

import type { QueryClient } from '@tanstack/react-query'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import {
  redoAttachmentAdd,
  redoAttachmentDelete,
  undoAttachmentAdd,
  undoAttachmentDelete,
} from '@/lib/actions/attachment-undo'
import {
  redoColumnCreate,
  redoColumnDelete,
  redoColumnRename,
  undoColumnCreate,
  undoColumnDelete,
  undoColumnRename,
} from '@/lib/actions/column-undo'
import {
  redoBulkLinkCreate,
  redoLinkCreate,
  redoLinkDelete,
  redoLinkUpdate,
  undoBulkLinkCreate,
  undoLinkCreate,
  undoLinkDelete,
  undoLinkUpdate,
} from '@/lib/actions/link-undo'
import {
  redoDeleteTickets,
  redoPasteTickets,
  redoTicketCreate,
  undoDeleteTickets,
  undoPasteTickets,
  undoTicketCreate,
} from '@/lib/actions/restore-tickets'
import {
  redoEdit,
  redoMove,
  redoSprintMove,
  undoEdit,
  undoMove,
  undoSprintMove,
} from '@/lib/actions/undo-entries'
import { formatTicketId } from '@/lib/ticket-format'
import { getEffectiveDuration, rawToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'

type ActionType = UndoEntry['action']['type']
type Step = (entry: UndoEntry, queryClient?: QueryClient) => Promise<unknown>

/** The keys of tickets as the board shows them now ("PUNT-7"), ids for those that are gone. */
function ticketKeysOf(projectId: string, ticketIds: string[]): string[] {
  const tickets = useBoardStore
    .getState()
    .getColumns(projectId)
    .flatMap((column) => column.tickets)
  return ticketIds.map((id) => {
    const ticket = tickets.find((t) => t.id === id)
    return ticket ? formatTicketId(ticket) : id
  })
}

/**
 * A step the board shows at once (move, edit, sprint move): announce it, and
 * when the server did not carry it out take the announcement back and show
 * what is stored.
 */
async function announced(
  saved: Promise<boolean>,
  entry: UndoEntry,
  queryClient: QueryClient | undefined,
  toast: { title: string; description: string; duration: number },
): Promise<void> {
  const toastId = showUndoRedoToast('success', toast)
  if (await saved) return
  rawToast.dismiss(toastId)
  queryClient?.invalidateQueries({ queryKey: ticketKeys.byProject(entry.projectId) })
}

const plural = (count: number, one: string, many: string) =>
  count === 1 ? one : `${count} ${many}`

const UNDO: Record<ActionType, Step> = {
  delete: (entry, queryClient) => undoDeleteTickets(entry, queryClient),
  paste: (entry) => undoPasteTickets(entry),
  ticketCreate: (entry) => undoTicketCreate(entry),
  update: (entry, queryClient) => {
    if (entry.action.type !== 'update') return Promise.resolve()
    const ids = entry.action.tickets.map((t) => t.ticketId)
    // Take back the fields the edit changed, and only those
    return announced(undoEdit(entry), entry, queryClient, {
      title: plural(ids.length, 'Change undone', 'changes undone'),
      description: ticketKeysOf(entry.projectId, ids).join(', '),
      duration: 3000,
    })
  },
  move: (entry, queryClient) => {
    if (entry.action.type !== 'move') return Promise.resolve()
    const ids = entry.action.moves.map((m) => m.ticketId)
    // The moved tickets go back where they were, on the board as it is now.
    // A table reorder is a move too.
    return announced(undoMove(entry), entry, queryClient, {
      title: plural(ids.length, 'Move undone', 'moves undone'),
      description: ticketKeysOf(entry.projectId, ids).join(', '),
      duration: 3000,
    })
  },
  sprintMove: (entry, queryClient) => {
    if (entry.action.type !== 'sprintMove') return Promise.resolve()
    const { moves, fromSprintName } = entry.action
    // The tickets return to their sprint and, when the move ranked them, to
    // the rows they sat by
    return announced(undoSprintMove(entry), entry, queryClient, {
      title: plural(moves.length, 'Sprint move undone', 'sprint moves undone'),
      description: `Moved back to ${fromSprintName}`,
      duration: 3000,
    })
  },
  columnCreate: undoColumnCreate,
  columnRename: undoColumnRename,
  columnDelete: undoColumnDelete,
  attachmentAdd: undoAttachmentAdd,
  attachmentDelete: undoAttachmentDelete,
  linkCreate: undoLinkCreate,
  bulkLinkCreate: undoBulkLinkCreate,
  linkDelete: undoLinkDelete,
  linkUpdate: undoLinkUpdate,
}

const REDO: Record<ActionType, Step> = {
  delete: (entry) => redoDeleteTickets(entry),
  paste: (entry, queryClient) => redoPasteTickets(entry, queryClient),
  ticketCreate: (entry, queryClient) => redoTicketCreate(entry, queryClient),
  update: (entry, queryClient) => {
    if (entry.action.type !== 'update') return Promise.resolve()
    const ids = entry.action.tickets.map((t) => t.ticketId)
    return announced(redoEdit(entry), entry, queryClient, {
      title: plural(ids.length, 'Change redone', 'changes redone'),
      description: ticketKeysOf(entry.projectId, ids).join(', '),
      duration: 3000,
    })
  },
  move: (entry, queryClient) => {
    if (entry.action.type !== 'move') return Promise.resolve()
    const { moves, toColumnName } = entry.action
    const keys = ticketKeysOf(
      entry.projectId,
      moves.map((m) => m.ticketId),
    )
    return announced(redoMove(entry), entry, queryClient, {
      title: plural(moves.length, 'Ticket moved', 'tickets moved'),
      description: `${keys.join(', ')} moved to ${toColumnName}`,
      duration: getEffectiveDuration(5000),
    })
  },
  sprintMove: (entry, queryClient) => {
    if (entry.action.type !== 'sprintMove') return Promise.resolve()
    const { moves, toSprintName } = entry.action
    return announced(redoSprintMove(entry), entry, queryClient, {
      title: plural(moves.length, 'Ticket moved', 'tickets moved'),
      description: `Moved to ${toSprintName}`,
      duration: getEffectiveDuration(5000),
    })
  },
  columnCreate: redoColumnCreate,
  columnRename: redoColumnRename,
  columnDelete: redoColumnDelete,
  attachmentAdd: redoAttachmentAdd,
  attachmentDelete: redoAttachmentDelete,
  linkCreate: redoLinkCreate,
  bulkLinkCreate: redoBulkLinkCreate,
  linkDelete: redoLinkDelete,
  linkUpdate: redoLinkUpdate,
}

async function run(direction: 'undo' | 'redo', queryClient?: QueryClient): Promise<boolean> {
  const store = useUndoStore.getState()
  // The lock first, then the stack: nothing is popped by a press that is ignored
  if (!store.tryStartProcessing()) return false
  try {
    const entry = direction === 'undo' ? store.popUndo() : store.popRedo()
    if (!entry) return false
    await (direction === 'undo' ? UNDO : REDO)[entry.action.type](entry, queryClient)
    return true
  } catch (error) {
    // The steps report their own failures; this is a bug in one of them
    console.error(`Failed to ${direction}:`, error)
    return true
  } finally {
    useUndoStore.getState().setProcessing(false)
  }
}

/**
 * Undo the last action (Ctrl+Z).
 *
 * @returns a promise that settles when the step is finished and the lock
 *          released: false when there was nothing to undo or another undo or
 *          redo is still running
 */
export function runUndo(queryClient?: QueryClient): Promise<boolean> {
  return run('undo', queryClient)
}

/** Redo the action that was undone last (Ctrl+Y / Ctrl+Shift+Z). */
export function runRedo(queryClient?: QueryClient): Promise<boolean> {
  return run('redo', queryClient)
}
