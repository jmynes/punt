/**
 * The one rule for where a ticket sits.
 *
 * `Ticket.order` is the ticket's rank in its project: every ticket of a
 * project has a different rank, and after a placement the ranks are exactly
 * 0..n-1. A board column shows its tickets by ascending rank, and so does a
 * sprint or the backlog in the table views, so no two tickets of a column (or
 * of a sprint) can share a position, and an order arranged in one view is the
 * order the other views are derived from.
 *
 * A rank per column (0..n-1 in each column) cannot do this: the table views
 * sort one sprint's tickets across columns by the same field, where the first
 * ticket of every column would tie at 0.
 *
 * This module is the rule itself, as pure functions, shared by the server
 * (`src/lib/ticket-positions.ts` applies it in a transaction under the
 * project lock) and the board store (which applies it optimistically). Both
 * compute the same ranks from the same request, so the board does not jump
 * when the server answers.
 */

import { ApiError } from '@/lib/api-errors'

/** What the rule needs to know about a ticket. */
export interface RankedTicket {
  id: string
  columnId: string
  order: number
  /** Breaks ties between equal `order` values: older update first */
  updatedAt?: Date | string | null
  /** Breaks ties that remain: lower number first */
  number?: number | null
}

/**
 * Where tickets go. At most one of `beforeTicketId`, `afterTicketId`, `index`
 * and `rank` says where; `columnId` says which column they end up in.
 *
 * - With none of the four: the bottom of `columnId` (a status change), or, when
 *   no column is given either, nowhere: the tickets stay where they are.
 * - The neighbour of `beforeTicketId`/`afterTicketId` can be in any column: the
 *   tickets take the rank next to it. On the board it is a card of the target
 *   column; in the table views it is a row of the same sprint.
 */
export interface TicketPlacement {
  /** The tickets to place, in the order they should end up in */
  ticketIds: string[]
  /** The column they go to. Omitted: each ticket stays in its column */
  columnId?: string
  /** Directly above this ticket */
  beforeTicketId?: string
  /** Directly below this ticket */
  afterTicketId?: string
  /**
   * At this index among the other tickets of the target column (`columnId`,
   * or the column of the first ticket): 0 is the top, anything past the end is
   * the bottom
   */
  index?: number
  /** At this rank in the project (the stored `order` value) */
  rank?: number
}

/** A ticket's place after a placement. */
export interface PlacedTicket {
  id: string
  columnId: string
  order: number
}

/**
 * A placement that cannot be carried out. The message is safe to show; in a
 * route `handleApiError` answers it with 400.
 */
export class TicketPlacementError extends ApiError {
  constructor(message: string) {
    super(400, message)
    this.name = 'TicketPlacementError'
  }
}

function timeOf(value: Date | string | null | undefined): number {
  if (value == null) return 0
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isNaN(time) ? 0 : time
}

/**
 * Display order: by rank; tickets that share a rank (data from before the
 * rule) by the older update first, then by the lower number. This is also the
 * order ties are repaired in, so a repair never changes what was shown.
 */
export function compareTicketRank(a: RankedTicket, b: RankedTicket): number {
  return (
    a.order - b.order ||
    timeOf(a.updatedAt) - timeOf(b.updatedAt) ||
    (a.number ?? 0) - (b.number ?? 0)
  )
}

/** The tickets in display order (a copy; equal tickets keep their given order). */
export function sortByRank<T extends RankedTicket>(tickets: readonly T[]): T[] {
  return [...tickets].sort(compareTicketRank)
}

function givenPositions(placement: TicketPlacement): number {
  return [
    placement.beforeTicketId,
    placement.afterTicketId,
    placement.index,
    placement.rank,
  ].filter((value) => value !== undefined).length
}

/**
 * Apply placements, one after the other, to the tickets of ONE project and
 * return every ticket in rank order with its new rank and column.
 *
 * With no placements this only renumbers: ranks become 0..n-1 in display
 * order, which is how ties left by older versions are repaired.
 *
 * @throws TicketPlacementError when a placement names a ticket that is not in
 *   `tickets`, uses one of the moved tickets as its own neighbour, or says
 *   where in more than one way
 */
export function applyPlacements(
  tickets: readonly RankedTicket[],
  placements: readonly TicketPlacement[] = [],
): PlacedTicket[] {
  let sequence = sortByRank(tickets).map((ticket) => ({
    id: ticket.id,
    columnId: ticket.columnId,
  }))

  for (const placement of placements) {
    sequence = applyOne(sequence, placement)
  }

  return sequence.map((ticket, order) => ({ ...ticket, order }))
}

type Slot = { id: string; columnId: string }

function applyOne(sequence: Slot[], placement: TicketPlacement): Slot[] {
  if (givenPositions(placement) > 1) {
    throw new TicketPlacementError(
      'Give only one of beforeTicketId, afterTicketId, index and order',
    )
  }

  const movedIds = [...new Set(placement.ticketIds)]
  if (movedIds.length === 0) return sequence

  const byId = new Map(sequence.map((ticket) => [ticket.id, ticket]))
  const moved: Slot[] = []
  for (const id of movedIds) {
    const ticket = byId.get(id)
    if (!ticket) {
      throw new TicketPlacementError('One or more tickets not found or do not belong to project')
    }
    moved.push({ id, columnId: placement.columnId ?? ticket.columnId })
  }

  const movedSet = new Set(movedIds)
  const rest = sequence.filter((ticket) => !movedSet.has(ticket.id))

  const neighbourIndex = (id: string): number => {
    if (movedSet.has(id)) {
      throw new TicketPlacementError('A ticket cannot be placed next to itself')
    }
    const index = rest.findIndex((ticket) => ticket.id === id)
    if (index === -1) {
      throw new TicketPlacementError('Neighbour ticket not found or does not belong to project')
    }
    return index
  }

  let insertAt: number | null = null
  if (placement.beforeTicketId !== undefined) {
    insertAt = neighbourIndex(placement.beforeTicketId)
  } else if (placement.afterTicketId !== undefined) {
    insertAt = neighbourIndex(placement.afterTicketId) + 1
  } else if (placement.rank !== undefined) {
    insertAt = Math.min(Math.max(Math.trunc(placement.rank), 0), rest.length)
  } else if (placement.index !== undefined || placement.columnId !== undefined) {
    // A position in the target column: above the ticket now at that index,
    // or below the column's last ticket
    const columnId = placement.columnId ?? byId.get(movedIds[0])?.columnId
    const inColumn = rest.filter((ticket) => ticket.columnId === columnId)
    const index = Math.max(Math.trunc(placement.index ?? Number.MAX_SAFE_INTEGER), 0)
    if (index < inColumn.length) {
      insertAt = rest.indexOf(inColumn[index])
    } else if (inColumn.length > 0) {
      insertAt = rest.indexOf(inColumn[inColumn.length - 1]) + 1
    }
    // An empty column has no neighbour to rank against: fall through
  } else {
    // No position and no column: nothing moves
    return sequence
  }

  if (insertAt === null) {
    // The tickets keep the ranks they hold between them, in the order asked for
    let next = 0
    return sequence.map((ticket) => (movedSet.has(ticket.id) ? moved[next++] : ticket))
  }

  return [...rest.slice(0, insertAt), ...moved, ...rest.slice(insertAt)]
}

/** One placement: see `applyPlacements`. */
export function applyPlacement(
  tickets: readonly RankedTicket[],
  placement: TicketPlacement,
): PlacedTicket[] {
  return applyPlacements(tickets, [placement])
}

/**
 * The placement that puts `ticketIds` at `index` among `columnTicketIds` (the
 * other tickets of the target column, top to bottom), named by neighbour
 * instead of by index. A neighbour still means the same card when someone
 * else has changed the column in the meantime; an index does not.
 *
 * `usable` filters out tickets that cannot be named to the server (ones still
 * being created): the nearest usable card is taken instead.
 */
export function placementAtIndex(
  ticketIds: string[],
  columnId: string | undefined,
  columnTicketIds: readonly string[],
  index: number,
  usable: (id: string) => boolean = () => true,
): TicketPlacement {
  const moved = new Set(ticketIds)
  const others = columnTicketIds.filter((id) => !moved.has(id))
  const at = Math.min(Math.max(index, 0), others.length)
  const base: TicketPlacement = columnId === undefined ? { ticketIds } : { ticketIds, columnId }

  const below = others.slice(at).find(usable)
  if (below !== undefined) return { ...base, beforeTicketId: below }
  const above = others.slice(0, at).reverse().find(usable)
  if (above !== undefined) return { ...base, afterTicketId: above }
  return base
}

/**
 * Where a block of tickets sits in a list, named by a neighbour: the first
 * ticket below the block that is not part of it, or else the nearest one above.
 * Empty when the list holds nothing but the block.
 *
 * `orderedIds` is the list as it should look after the move (a sprint's rows,
 * a column's cards), with the moved tickets already in place.
 */
export function neighbourInList(
  orderedIds: readonly string[],
  movedIds: ReadonlySet<string>,
  usable: (id: string) => boolean = () => true,
): { beforeTicketId: string } | { afterTicketId: string } | Record<string, never> {
  const first = orderedIds.findIndex((id) => movedIds.has(id))
  if (first === -1) return {}
  const isNeighbour = (id: string) => !movedIds.has(id) && usable(id)

  const below = orderedIds.slice(first + 1).find(isNeighbour)
  if (below !== undefined) return { beforeTicketId: below }
  const above = orderedIds.slice(0, first).reverse().find(isNeighbour)
  if (above !== undefined) return { afterTicketId: above }
  return {}
}

/**
 * "Send to top" / "send to bottom" of a list (a sprint's rows, the backlog):
 * the placement that puts the moving tickets, in the order the list shows
 * them, directly above the first other ticket of the list or directly below
 * the last one. Null when there is nothing to do: the list holds no other
 * ticket, or the moving tickets are its first (or last) rows already.
 *
 * `listTickets` is the list in display order; tickets joining the list from
 * elsewhere are appended to it in the order they should keep.
 */
export function edgePlacement(
  listTickets: ReadonlyArray<{ id: string }>,
  movingIds: ReadonlySet<string>,
  position: 'top' | 'bottom',
): (TicketPlacement & ({ beforeTicketId: string } | { afterTicketId: string })) | null {
  const ticketIds = listTickets.filter((t) => movingIds.has(t.id)).map((t) => t.id)
  const others = listTickets.filter((t) => !movingIds.has(t.id))
  const neighbour = position === 'top' ? others[0] : others[others.length - 1]
  if (ticketIds.length === 0 || neighbour === undefined) return null

  // Already there: placing them "directly above" would still pull them past
  // tickets of other lists that rank in between, and reorder a board column
  const edge =
    position === 'top'
      ? listTickets.slice(0, ticketIds.length)
      : listTickets.slice(listTickets.length - ticketIds.length)
  if (edge.every((t) => movingIds.has(t.id))) return null

  return position === 'top'
    ? { ticketIds, beforeTicketId: neighbour.id }
    : { ticketIds, afterTicketId: neighbour.id }
}

/**
 * The index, in the whole column, of the card a group of dragged cards is
 * dropped above. A drop reports its index among the cards that are not being
 * dragged; a reorder of several cards wants the card they land above by its
 * index in the column as it is now (`columnIds.length` for the bottom).
 */
export function columnIndexOfDrop(
  columnIds: readonly string[],
  draggedIds: readonly string[],
  indexAmongOthers: number,
): number {
  const dragged = new Set(draggedIds)
  const cardBelow = columnIds.filter((id) => !dragged.has(id))[Math.max(0, indexAmongOthers)]
  return cardBelow === undefined ? columnIds.length : columnIds.indexOf(cardBelow)
}
