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
 *   - the server gets one request: the sprint of the joining rows and a
 *     placement that names the neighbouring row, applied in one transaction.
 *     No position number is sent, and the browser keeps no order of its own.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { keepActivityTokens } from '@/lib/actions/activity-tokens'
import { boardPlaces } from '@/lib/actions/board-places'
import { changedPositions, copyColumns } from '@/lib/actions/column-restore'
import { sendPlacements } from '@/lib/actions/placement-request'
import { rollbackPlaces } from '@/lib/actions/rollback'
import { rankTicketGroups } from '@/lib/actions/ticket-actions'
import { lastRegistered } from '@/lib/actions/undo-failure'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { planSectionDrop, sectionKey } from '@/lib/section-drop'
import type { TicketPlacement } from '@/lib/ticket-order'
import { getEffectiveDuration, rawToast, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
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
 * The server gets ONE request (placement-request.ts): the sprint of the
 * joining rows and the rank of all moved rows change together, with the
 * sprint history and the activity entries, or nothing changes. When it
 * refuses, the move is taken back on the board, and only the move (what
 * arrived meanwhile stays, rollback.ts), and nothing is left to undo.
 *
 * @returns false when the server refused: nothing moved (a toast says so)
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

  // A reorder within the section: its own undo entry, a move like the board's
  if (joining.length === 0) {
    return placement
      ? rankTicketGroups({
          projectId,
          placements: [placement],
          tabId,
          options: { undo: true, rankOnly: true },
        })
      : true
  }

  const board = useBoardStore.getState()
  const columnsBefore = copyColumns(board.getColumns(projectId))
  const placesBefore = boardPlaces(columnsBefore)

  // Optimistic: the sprint, then the rank by the shared position rule
  // (src/lib/ticket-order.ts), so the table shows what the server will store
  board.updateTickets(
    projectId,
    joining.map((ticket) => ({
      ticketId: ticket.id,
      updates: { sprintId: target.sprintId, sprint: target.sprint ?? null },
    })),
  )
  if (placement) board.placeTickets(projectId, [placement])
  const columnsAfter = useBoardStore.getState().getColumns(projectId)
  const placesAfter = boardPlaces(columnsAfter)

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
    placement ? { placesBefore, placesAfter, rankedIds: placement.ticketIds } : undefined,
  )
  const entry = lastRegistered()

  if (isDemoMode()) {
    // No server: the demo data takes the sprints and the ranks
    for (const ticket of joining) {
      await updateTicketAPI(projectId, ticket.id, { sprintId: target.sprintId })
    }
    for (const { ticketId, columnId, order } of changedPositions(columnsBefore, columnsAfter)) {
      demoStorage.setTicketPlace(projectId, ticketId, { columnId, order })
    }
    return true
  }

  // The rows that join without being ranked change sprint only; the ranked
  // rows all land in the target section (the ones that were in it already
  // keep their sprint)
  const ranked = new Set(placement?.ticketIds ?? [])
  const sprintOnly = joining.filter((ticket) => !ranked.has(ticket.id)).map((ticket) => ticket.id)
  try {
    const answer = await sendPlacements(
      projectId,
      [
        ...(sprintOnly.length > 0 ? [{ ticketIds: sprintOnly, sprintId: target.sprintId }] : []),
        ...(placement ? [{ ...placement, sprintId: target.sprintId }] : []),
      ],
      { failure: 'Failed to move tickets', tabId },
    )
    // Undo takes the history of the move with it
    keepActivityTokens(entry, answer)
    return true
  } catch (error) {
    // Nothing moved on the server: take the move back, and only the move
    const shown = new Map(
      useBoardStore
        .getState()
        .getColumns(projectId)
        .flatMap((column) => column.tickets.map((ticket) => [ticket.id, ticket] as const)),
    )
    useBoardStore.getState().updateTickets(
      projectId,
      joining
        // A row somebody (or the next action) sent elsewhere since is left there
        .filter((ticket) => (shown.get(ticket.id)?.sprintId ?? null) === target.sprintId)
        .map((ticket) => ({
          ticketId: ticket.id,
          updates: { sprintId: ticket.sprintId, sprint: ticket.sprint },
        })),
    )
    if (placement) {
      rollbackPlaces(projectId, placesBefore, placesAfter, placement.ticketIds, { rankOnly: true })
    }
    // There is nothing to undo
    if (entry) useUndoStore.getState().discardEntry(entry)
    showToast.error(
      joining.length === 1 ? 'Failed to move ticket' : `Failed to move ${joining.length} tickets`,
      { description: error instanceof Error && error.message ? error.message : undefined },
    )
    return false
  }
}

export interface SendToSectionParams {
  projectId: string
  /** The tickets that change section, as they are before the move */
  tickets: TicketWithRelations[]
  target: SectionTarget
  fromLabel?: string
  /** What to tell the user at once; taken back when the server refuses */
  toast: { title: string; description?: string }
  tabId: string
}

/**
 * Tickets sent to a sprint or to the backlog without a position (context
 * menu: Add to sprint, Remove from sprint). They keep their ranks.
 *
 * The board and the undo stack are updated and the move is announced before
 * this returns. One request changes every ticket or none: when the server
 * refuses, the tickets are shown where they are, the announcement is taken
 * back and nothing is left to undo.
 *
 * @returns a promise of whether the server saved the move
 */
export function sendTicketsToSection({
  projectId,
  tickets,
  target,
  fromLabel,
  toast,
  tabId,
}: SendToSectionParams): Promise<boolean> {
  const saved = landTicketsInSection({
    projectId,
    joining: tickets,
    placement: null,
    target,
    fromLabel,
    tabId,
  })
  const toastId = showUndoRedoToast('success', {
    title: toast.title,
    description: toast.description,
    duration: getEffectiveDuration(5000),
  })
  return saved.then((ok) => {
    if (!ok) rawToast.dismiss(toastId)
    return ok
  })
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
