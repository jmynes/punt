/**
 * A board reduced to who sat where.
 *
 * Kept apart from `column-restore.ts` so that the undo store can use it
 * without importing the actions (which import the stores).
 */

import type { BoardPlaces } from '@/lib/actions/types'

/**
 * What an undo entry needs to put tickets back: each column with its tickets,
 * and of a ticket only its rank (with what breaks a tie) and its resolution.
 * A copy: later changes to the board do not reach it.
 */
export function boardPlaces(columns: BoardPlaces): BoardPlaces {
  return columns.map((column) => ({
    id: column.id,
    tickets: column.tickets.map(({ id, order, updatedAt, number, resolution, resolvedAt }) => ({
      id,
      order,
      updatedAt,
      number,
      resolution,
      resolvedAt,
    })),
  }))
}
