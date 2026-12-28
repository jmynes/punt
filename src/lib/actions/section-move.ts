/**
 * Moving rows in the sprint and backlog tables: a drop at a position, and the
 * context menu's Move > Top / Bottom of a section (send-to-edge.ts).
 *
 * Both come to the same thing: some rows join a section (their sprint
 * changes), and all the rows that were moved rank next to a row of that
 * section. `landTicketsInSection` does it once, for both:
 *
 *   - the board store is updated at once, the ranks by the shared position
 *     rule (src/lib/ticket-order.ts), so the table shows what the server will
 *     store;
 *   - one undo entry takes it all back: the sprint AND the rank, each row next
 *     to the row it sat by (undo-entries.ts);
 *   - the server gets the sprint of each joining row and one placement that
 *     names the neighbouring row. No position number is sent, and the browser
 *     keeps no order of its own.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { boardPlaces } from '@/lib/actions/board-places'
import { rankTicketGroups } from '@/lib/actions/ticket-actions'
import { planSectionDrop, sectionKey } from '@/lib/section-drop'
import type { TicketPlacement } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'

/** The section rows land in: a sprint, or the backlog (`sprintId` null). */
export interface SectionTarget {
  sprintId: string | null
  name: string
  /** The sprint as tickets carry it, for the optimistic update */
  sprint?: TicketWithRelations['sprint']
}

type SprintLike = NonNullable<TicketWithRelations['sprint']>

/** The section of a sprint id as the views know it: its name, and the sprint for the tickets. */
export function sectionTargetOf(
  sprintId: string | null,
  sprints: ReadonlyArray<SprintLike> | undefined,
): SectionTarget {
  if (sprintId === null) return { sprintId: null, name: 'Backlog', sprint: null }
  const sprint = sprints?.find((s) => s.id === sprintId)
  return {
    sprintId,
    name: sprint?.name ?? 'Sprint',
    sprint: sprint
      ? {
          id: sprint.id,
          name: sprint.name,
          status: sprint.status,
          startDate: sprint.startDate,
          endDate: sprint.endDate,
        }
      : null,
  }
}

/** Where tickets are, in words: "Backlog", a sprint's name, or "multiple sprints". */
export function sectionsLabel(
  tickets: ReadonlyArray<Pick<TicketWithRelations, 'sprintId'>>,
  sprints: ReadonlyArray<SprintLike> | undefined,
): string {
  const from = [...new Set(tickets.map((ticket) => ticket.sprintId ?? null))]
  return from.length === 1 ? sectionTargetOf(from[0], sprints).name : 'multiple sprints'
}

/** A rank next to a row: the tickets, and the row they land directly above or below. */
export type RankPlacement = Pick<TicketPlacement, 'ticketIds'> &
  ({ beforeTicketId: string } | { afterTicketId: string })

export interface LandInSectionParams {
  projectId: string
  /** The tickets that come from another section, as they are before the move */
  joining: TicketWithRelations[]
  /** Where the moved tickets rank; null: they keep the ranks they have */
  placement: RankPlacement | null
  target: SectionTarget
  /** Where the joining tickets come from, for the undo entry (default: their sprints' names) */
  fromLabel?: string
  tabId: string
}

function defaultFromLabel(joining: TicketWithRelations[]): string {
  const names = [
    ...new Set(joining.map((t) => (t.sprintId ? (t.sprint?.name ?? 'Sprint') : 'Backlog'))),
  ]
  return names.length === 1 ? names[0] : 'multiple locations'
}

/**
 * Put tickets in a section, at a rank. The board store and the undo stack are
 * updated before this function first waits, so a caller that does not await
 * it sees the move at once.
 *
 * @returns false when the server refused part of it: the ranks were rolled
 *   back, or the tickets it refused are back in their section (a toast says so)
 */
export async function landTicketsInSection({
  projectId,
  joining,
  placement,
  target,
  fromLabel,
  tabId,
}: LandInSectionParams): Promise<boolean> {
  if (joining.length === 0 && !placement) return true

  const board = useBoardStore.getState()
  const placesBefore = boardPlaces(board.getColumns(projectId))

  if (joining.length > 0) {
    board.updateTickets(
      projectId,
      joining.map((ticket) => ({
        ticketId: ticket.id,
        updates: { sprintId: target.sprintId, sprint: target.sprint ?? null },
      })),
    )
  }

  // Optimistic now (rankTicketGroups places the tickets before it first
  // waits); the request goes out with the sprint changes. A reorder within
  // the section is its own undo entry, a move like the board's.
  const ranked = placement
    ? rankTicketGroups({
        projectId,
        placements: [placement],
        tabId,
        options: { undo: joining.length === 0, rankOnly: true },
      })
    : Promise.resolve(true)

  if (joining.length === 0) return ranked

  // One entry for the sprint and the rank: undo restores both
  useUndoStore.getState().pushSprintMove(
    projectId,
    joining.map((ticket) => ({
      ticketId: ticket.id,
      fromSprintId: ticket.sprintId,
      toSprintId: target.sprintId,
    })),
    fromLabel ?? defaultFromLabel(joining),
    target.name,
    false,
    placement
      ? {
          placesBefore,
          placesAfter: boardPlaces(useBoardStore.getState().getColumns(projectId)),
          rankedIds: placement.ticketIds,
        }
      : undefined,
  )
  const entry = useUndoStore.getState().undoStack.at(-1)

  const refused: TicketWithRelations[] = []
  let reason = 'Failed to move tickets'
  await Promise.all(
    joining.map(async (ticket) => {
      try {
        await updateTicketAPI(projectId, ticket.id, { sprintId: target.sprintId })
      } catch (error) {
        refused.push(ticket)
        if (error instanceof Error && error.message) reason = error.message
      }
    }),
  )

  if (refused.length > 0) {
    // They did not move: show them where they are
    useBoardStore.getState().updateTickets(
      projectId,
      refused.map((ticket) => ({
        ticketId: ticket.id,
        updates: { sprintId: ticket.sprintId, sprint: ticket.sprint },
      })),
    )
    // Nothing moved: there is nothing to undo
    if (refused.length === joining.length && entry) useUndoStore.getState().discardEntry(entry)
    showToast.error(
      refused.length === 1 ? 'Failed to move ticket' : `Failed to move ${refused.length} tickets`,
      { description: reason },
    )
  }

  return (await ranked) && refused.length === 0
}

export interface DropInSectionParams {
  projectId: string
  /**
   * The table's sections with the rows each one SHOWS (after filters and
   * search), top to bottom, in the order the page shows the sections. The
   * section key is the sprint's id, or `BACKLOG_SECTION`.
   */
  sections: ReadonlyArray<{ id: string; tickets: ReadonlyArray<TicketWithRelations> }>
  /** The dragged rows: the selection, or the one row that was grabbed */
  draggedIds: readonly string[]
  target: SectionTarget
  /** The drop index among the target's rows, dragged ones counted (none: the bottom) */
  insertAt: number | undefined
  /**
   * False when the target section is sorted by a column header: the rows are
   * shown where the sort puts them, so the drop has no position. Rows from
   * elsewhere join the section and keep their ranks; nothing is reordered.
   */
  positioned?: boolean
  fromLabel?: string
  tabId: string
}

export interface SectionDropResult {
  /** The rows that changed section, as they were before */
  joining: TicketWithRelations[]
  /** Every row that was placed, in the order they landed */
  ticketIds: string[]
  /** Resolves when the server has answered: false when it refused part of the drop */
  saved: Promise<boolean>
}

/**
 * Rows dropped in a section of the table: everything dragged lands together
 * at the drop position, in the order the table shows it, next to the row the
 * user dropped it by (src/lib/section-drop.ts).
 *
 * The store and the undo stack are updated before this returns. Null when the
 * drop changes nothing.
 */
export function dropTicketsInSection({
  projectId,
  sections,
  draggedIds,
  target,
  insertAt,
  positioned = true,
  fromLabel,
  tabId,
}: DropInSectionParams): SectionDropResult | null {
  const plan = planSectionDrop(sections, draggedIds, sectionKey(target.sprintId), insertAt)
  if (!plan) return null

  const shown = new Map(sections.flatMap((s) => s.tickets).map((ticket) => [ticket.id, ticket]))
  const joining = plan.joiningIds
    .map((id) => shown.get(id))
    .filter((ticket): ticket is TicketWithRelations => ticket !== undefined)

  const { position } = plan
  const hasNeighbour = 'beforeTicketId' in position || 'afterTicketId' in position
  const placement =
    positioned && hasNeighbour
      ? ({ ticketIds: plan.ticketIds, ...position } as RankPlacement)
      : null
  if (joining.length === 0 && !placement) return null

  return {
    joining,
    ticketIds: plan.ticketIds,
    saved: landTicketsInSection({ projectId, joining, placement, target, fromLabel, tabId }),
  }
}
