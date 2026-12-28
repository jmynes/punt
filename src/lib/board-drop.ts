/**
 * What dropping dragged cards on a board column asks for.
 *
 * A selection can span columns. Dropped on a column, all of it lands together
 * at the drop position, in the order the board shows the cards: that is a
 * move, also for the selected cards that are in the target column already.
 * Only when every dragged card is in the target column is the drop a reorder.
 */

import { columnIndexOfDrop } from '@/lib/ticket-order'

export type CardDrop =
  | {
      kind: 'reorder'
      columnId: string
      ticketIds: string[]
      /**
       * One card: the index it ends up at. Several: the index, in the column
       * as it is, of the card they land above (the column's length: the bottom)
       */
      targetIndex: number
    }
  | {
      kind: 'move'
      toColumnId: string
      ticketIds: string[]
      /** Index among the cards of the target column that are not being dragged */
      toIndex: number
    }

/**
 * `columns` is the board when the drag started; `indexAmongOthers` is where
 * the cards were dropped, counted among the cards of the target column that
 * are not being dragged. Null when there is nothing to do: the column or the
 * dragged cards are not on the board.
 */
export function planCardDrop(
  columns: ReadonlyArray<{ id: string; tickets: ReadonlyArray<{ id: string }> }>,
  draggedIds: readonly string[],
  targetColumnId: string,
  indexAmongOthers: number,
): CardDrop | null {
  const target = columns.find((column) => column.id === targetColumnId)
  if (!target) return null

  const onBoard = new Set(columns.flatMap((column) => column.tickets.map((t) => t.id)))
  const ticketIds = draggedIds.filter((id) => onBoard.has(id))
  if (ticketIds.length === 0) return null

  const targetIds = target.tickets.map((t) => t.id)
  const allInTarget = ticketIds.every((id) => targetIds.includes(id))
  if (!allInTarget) {
    return { kind: 'move', toColumnId: targetColumnId, ticketIds, toIndex: indexAmongOthers }
  }

  return {
    kind: 'reorder',
    columnId: targetColumnId,
    ticketIds,
    targetIndex:
      ticketIds.length === 1
        ? indexAmongOthers
        : columnIndexOfDrop(targetIds, ticketIds, indexAmongOthers),
  }
}
