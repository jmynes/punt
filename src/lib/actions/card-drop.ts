/**
 * Cards dropped on a board column: what the board's drag handler does with a
 * drop, once it knows where it was.
 *
 * `planCardDrop` (src/lib/board-drop.ts) says what the drop asks for: a
 * reorder when every dragged card is in the target column, otherwise a move
 * of the whole selection to the drop position, the selected cards that are in
 * the target column already included. This carries it out with the matching
 * action, so the handler in `kanban-board.tsx` holds no rule of its own.
 */

import { moveTickets, reorderTickets } from '@/lib/actions/ticket-actions'
import { type CardDrop, type DropList, planCardDrop } from '@/lib/board-drop'

export interface DropCardsParams {
  projectId: string
  /** The board as it was when the drag started */
  columns: ReadonlyArray<DropList>
  draggedIds: readonly string[]
  targetColumnId: string
  /** Where they were dropped, counted among the cards of the target column that are not dragged */
  indexAmongOthers: number
  /** Whether the column shows a sort other than the manual order */
  isSorted: (columnId: string) => boolean
  tabId: string
}

export type CardDropOutcome =
  /** Nothing to do: the column or the dragged cards are gone */
  | { kind: 'none' }
  /** A reorder in a sorted column: the manual order is not what it shows */
  | { kind: 'blocked'; columnId: string }
  | { kind: 'done'; drop: CardDrop }

/**
 * Carry out a drop. The store and the undo stack are updated before this
 * returns; the request goes out in the background (the actions roll back and
 * report a refusal themselves).
 */
export function dropCards({
  projectId,
  columns,
  draggedIds,
  targetColumnId,
  indexAmongOthers,
  isSorted,
  tabId,
}: DropCardsParams): CardDropOutcome {
  const drop = planCardDrop(columns, draggedIds, targetColumnId, indexAmongOthers)
  if (!drop) return { kind: 'none' }

  if (drop.kind === 'reorder') {
    if (isSorted(drop.columnId)) return { kind: 'blocked', columnId: drop.columnId }
    void reorderTickets({
      projectId,
      columnId: drop.columnId,
      ticketIds: drop.ticketIds,
      targetIndex: drop.targetIndex,
      tabId,
    })
  } else {
    void moveTickets({
      projectId,
      ticketIds: drop.ticketIds,
      toColumnId: drop.toColumnId,
      toIndex: drop.toIndex,
      tabId,
    })
  }
  return { kind: 'done', drop }
}
