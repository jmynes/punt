/**
 * Where rows dropped in a section of the sprint/backlog table rank.
 *
 * A section (a sprint's rows, the backlog's) lists its tickets by rank, the
 * same for everybody; the drop names the row the dragged rows now sit next
 * to, and the store and the server work out the ranks from that
 * (src/lib/ticket-order.ts). The table keeps no order of its own.
 *
 * The rule is the board's (src/lib/board-drop.ts), with sections for columns:
 * everything that is dragged lands together at the drop position, in the order
 * the table shows it, also the dragged rows that are in the target section
 * already. The neighbour is a row the user sees: with a filter or a search on,
 * the rows that are hidden keep their side of it.
 */

import { type DropList, landingPlacement, planCardDrop } from '@/lib/board-drop'

/** The key of the backlog among the table's sections (sprints go by their id). */
export const BACKLOG_SECTION = 'backlog'

export function sectionKey(sprintId: string | null | undefined): string {
  return sprintId ?? BACKLOG_SECTION
}

/**
 * The drop index for a pointer over a row of a section: the row's index among
 * the rows the section SHOWS (the dragged rows land above it). Over no row
 * (the section itself, its empty space): the bottom.
 *
 * The drop indicator is drawn at this index in the list the table renders,
 * and `planSectionDrop` reads it in the same list, so the line the user sees
 * is where the rows land, also with a filter on.
 */
export function dropIndexOver(section: DropList | undefined, overRowId: string | null): number {
  const rows = section?.tickets ?? []
  const index = overRowId === null ? -1 : rows.findIndex((row) => row.id === overRowId)
  return index === -1 ? rows.length : index
}

export interface SectionDrop {
  /** The rows that are placed, in the order they land */
  ticketIds: string[]
  /** Those of them that come from another section and join this one */
  joiningIds: string[]
  /** The row they land directly above, or else directly below; empty: no row to rank against */
  position: { beforeTicketId: string } | { afterTicketId: string } | Record<string, never>
}

/**
 * `sections` are the table's sections with the rows each one SHOWS, in the
 * order the page shows them; `insertAt` is the drop index among the rows of
 * the target section, the dragged ones still counted (none: the bottom).
 *
 * Null when there is nothing to do: the section is not shown, none of the
 * dragged rows is, or the rows were dropped where they are already.
 */
export function planSectionDrop(
  sections: ReadonlyArray<DropList>,
  draggedIds: readonly string[],
  targetSectionId: string,
  insertAt: number | undefined,
): SectionDrop | null {
  const target = sections.find((section) => section.id === targetSectionId)
  if (!target) return null

  // The drop index counts the dragged rows above it; the rows that stay do not
  const dragged = new Set(draggedIds)
  const index = Math.min(Math.max(insertAt ?? target.tickets.length, 0), target.tickets.length)
  const draggedAbove = target.tickets.slice(0, index).filter((row) => dragged.has(row.id)).length
  const indexAmongOthers = index - draggedAbove

  const drop = planCardDrop(sections, draggedIds, targetSectionId, indexAmongOthers)
  if (!drop) return null

  const { ticketIds, beforeTicketId, afterTicketId } = landingPlacement(
    sections,
    drop.ticketIds,
    targetSectionId,
    indexAmongOthers,
  )
  const inTarget = new Set(target.tickets.map((row) => row.id))

  if (drop.kind === 'reorder') {
    // Dropped where they are already (a row let go on itself): nothing to do
    const landing = new Set(ticketIds)
    const staying = target.tickets.filter((row) => !landing.has(row.id)).map((row) => row.id)
    const after = [
      ...staying.slice(0, indexAmongOthers),
      ...ticketIds,
      ...staying.slice(indexAmongOthers),
    ]
    if (after.every((id, at) => id === target.tickets[at]?.id)) return null
  }
  return {
    ticketIds,
    // A reorder (planCardDrop's word for "all of it is in the target") joins nobody
    joiningIds: drop.kind === 'reorder' ? [] : ticketIds.filter((id) => !inTarget.has(id)),
    position:
      beforeTicketId !== undefined
        ? { beforeTicketId }
        : afterTicketId !== undefined
          ? { afterTicketId }
          : {},
  }
}
