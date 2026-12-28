/**
 * Handling for a batch of ticket creates where the server saved only some.
 *
 * Paste, redo of a paste and undo of a delete show their tickets on the board
 * before the server has answered, then create them with
 * `batchCreateTicketsAPI`, which reports the ones it could not create by
 * leaving them out of its result. Those rows must not stay on screen as if
 * they existed, and the user must be told.
 */

import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import type { TicketWithRelations } from '@/types'

export interface DiscardFailedCreatesParams {
  projectId: string
  /** IDs the tickets were shown under while the request was in flight */
  optimisticIds: string[]
  /** Result of `batchCreateTicketsAPI`: optimistic ID -> saved ticket */
  serverTickets: Map<string, TicketWithRelations>
  /** What was being done to the tickets, for the message: "pasted", "restored" */
  verb: string
  /** The toast that already announced the action as done, to take back */
  optimisticToastId?: string | number
}

function failureTitle(failed: number, total: number, verb: string): string {
  if (total === 1) return `Ticket could not be ${verb}`
  if (failed === total) return `None of the ${total} tickets could be ${verb}`
  return `${failed} of ${total} tickets could not be ${verb}`
}

/**
 * Remove the optimistic rows of the tickets the server did not save and tell
 * the user how many failed. Does nothing when every ticket was saved.
 *
 * @returns how many tickets failed
 */
export function discardFailedCreates(params: DiscardFailedCreatesParams): number {
  const { projectId, optimisticIds, serverTickets, verb, optimisticToastId } = params

  const failedIds = optimisticIds.filter((id) => !serverTickets.has(id))
  if (failedIds.length === 0) return 0

  const boardState = useBoardStore.getState()
  const selectionState = useSelectionStore.getState()
  const uiState = useUIStore.getState()
  for (const id of failedIds) {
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
  showToast.error(failureTitle(failedIds.length, optimisticIds.length, verb), {
    description:
      failedIds.length === 1
        ? 'The server did not save it, so it was removed.'
        : 'The server did not save them, so they were removed.',
  })

  return failedIds.length
}
