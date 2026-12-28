/**
 * Handling for a batch of ticket creates that the server refused.
 *
 * Paste, redo of a paste or create and undo of a delete show their tickets on
 * the board before the server has answered, then save them with
 * `batchCreateTicketsAPI`. That request saves all of its tickets or none, so
 * when it fails none of the rows on screen exist: they must all go, and the
 * user must be told.
 */

import { TicketBatchError } from '@/lib/data-provider'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import type { TicketWithRelations } from '@/types'

export interface DiscardFailedCreatesParams {
  projectId: string
  /** The tickets as shown while the request was in flight, in request order */
  tickets: TicketWithRelations[]
  /** What was being done to the tickets, for the message: "pasted", "restored" */
  verb: string
  /** What `batchCreateTicketsAPI` threw */
  error: unknown
  /** The toast that already announced the action as done, to take back */
  optimisticToastId?: string | number
  /** How the user can try again, as a sentence: "Press Ctrl+Z to try again." */
  retryHint?: string
}

/** Why the batch failed, naming the ticket at fault when the server did. */
function failureReason(tickets: TicketWithRelations[], error: unknown): string {
  const message = error instanceof Error && error.message ? error.message : 'The request failed'
  const reason = message.replace(/\.$/, '')
  const refused =
    error instanceof TicketBatchError && error.index !== undefined
      ? tickets[error.index]
      : undefined
  return refused && tickets.length > 1 ? `"${refused.title}": ${reason}` : reason
}

/**
 * Remove the optimistic rows of a batch the server did not save and tell the
 * user why.
 */
export function discardFailedCreates(params: DiscardFailedCreatesParams): void {
  const { projectId, tickets, verb, error, optimisticToastId, retryHint } = params

  const boardState = useBoardStore.getState()
  const selectionState = useSelectionStore.getState()
  const uiState = useUIStore.getState()
  for (const { id } of tickets) {
    boardState.removeTicket(projectId, id)
    if (selectionState.isSelected(id)) {
      selectionState.toggleTicket(id)
    }
    if (uiState.activeTicketId === id) {
      uiState.setActiveTicketId(null)
    }
  }

  // The success toast was shown before the server answered and is now wrong.
  if (optimisticToastId !== undefined) {
    showToast.dismiss(optimisticToastId)
  }

  const single = tickets.length === 1
  showToast.error(
    single ? `Ticket could not be ${verb}` : `${tickets.length} tickets could not be ${verb}`,
    {
      description: [
        `${failureReason(tickets, error)}.`,
        single ? 'It was not saved.' : 'None of them was saved.',
        retryHint,
      ]
        .filter(Boolean)
        .join(' '),
    },
  )
}
