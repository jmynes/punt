/**
 * What dropping dragged cards on a board column asks for.
 *
 * A selection can span columns. Dropped on a column, all of it lands together
 * at the drop position, in the order the board shows the cards: that is a
 * move, also for the selected cards that are in the target column already.
 * Only when every dragged card is in the target column is the drop a reorder.
 */

import { columnIndexOfDrop, placementAtIndex, type TicketPlacement } from '@/lib/ticket-order'

/**
 * A list tickets are dropped on, with its tickets as shown, top to bottom: a
 * board column, or a section of the sprint/backlog table. The lists are given
 * in the order the view shows them (board: left to right; table: top to bottom).
 */
export interface DropList {
  id: string
  tickets: ReadonlyArray<{ id: string }>
}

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
  columns: ReadonlyArray<DropList>,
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

/**
 * The tickets of `ticketIds` that are on the lists, in the order the view
 * shows them: first list first, then top to bottom, whatever order they were
 * selected in.
 */
export function inListOrder(
  lists: ReadonlyArray<DropList>,
  ticketIds: readonly string[],
): string[] {
  const wanted = new Set(ticketIds)
  return lists.flatMap((list) => list.tickets.filter((t) => wanted.has(t.id)).map((t) => t.id))
}

/**
 * Where dropped tickets land: together, in the order the view shows them,
 * next to the ticket of the target list that is at `indexAmongOthers` (counted
 * among the tickets of the target list that are not landing). The neighbour is
 * a ticket the user can see, so tickets the view does not show (filtered out,
 * of another sprint) keep their side of it.
 *
 * The one rule for a drop, on the board (`moveTickets`, which adds the column)
 * and in the table (`planSectionDrop`). `usable` leaves out neighbours that
 * cannot be named to the server (tickets still being created).
 */
export function landingPlacement(
  lists: ReadonlyArray<DropList>,
  ticketIds: readonly string[],
  targetListId: string,
  indexAmongOthers: number,
  usable?: (id: string) => boolean,
): TicketPlacement {
  const target = lists.find((list) => list.id === targetListId)
  return placementAtIndex(
    inListOrder(lists, ticketIds),
    undefined,
    target?.tickets.map((t) => t.id) ?? [],
    indexAmongOthers,
    usable,
  )
}
