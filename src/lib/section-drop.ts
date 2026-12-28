/**
 * Where rows dropped in a section of the sprint/backlog table rank.
 *
 * A section (a sprint's rows, the backlog's) lists its tickets by rank, the
 * same for everybody; the drop names the row the dragged rows now sit next
 * to, and the store and the server work out the ranks from that
 * (src/lib/ticket-order.ts). The table keeps no order of its own.
 */

import { neighbourInList } from '@/lib/ticket-order'

export interface SectionDrop {
  /** The rows that are placed, in the order they land */
  ticketIds: string[]
  /** The row they land directly above, or else directly below */
  position: ReturnType<typeof neighbourInList>
}

/**
 * `section` is the target section as shown, top to bottom; `landing` are the
 * rows to place (rows of the section that were dragged, or rows joining it
 * from another section); `insertAt` is the drop index in `section` with the
 * dragged rows still counted (none: the bottom).
 */
export function planSectionDrop(
  section: ReadonlyArray<{ id: string }>,
  landing: ReadonlyArray<{ id: string }>,
  draggedIds: ReadonlySet<string>,
  insertAt: number | undefined,
): SectionDrop {
  const staying = section.filter((row) => !draggedIds.has(row.id))
  // The drop index counts the dragged rows above it; the rows that stay do not
  const index = Math.min(insertAt ?? section.length, section.length)
  const draggedAbove = section.slice(0, index).filter((row) => draggedIds.has(row.id)).length
  const at = index - draggedAbove

  const ticketIds = landing.map((row) => row.id)
  const after = [...staying.slice(0, at), ...landing, ...staying.slice(at)].map((row) => row.id)
  return { ticketIds, position: neighbourInList(after, new Set(ticketIds)) }
}
