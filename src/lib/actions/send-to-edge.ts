/**
 * The context menu's Move > Top / Bottom.
 *
 * The menu heads the two entries with the name of a list, and the tickets go
 * to the top or bottom of the list it names:
 *
 *   - on the board the list is a column: each selected card goes to the top of
 *     its own column, above the first card the board shows there (the board
 *     shows one sprint), and no further;
 *   - in the sprint and backlog tables the list is a section: every selected
 *     row goes to the top of the section named, and the rows that are in
 *     another section join it.
 *
 * Both are placements next to a neighbouring ticket: the store applies them
 * now and the server applies the same ones (src/lib/ticket-order.ts). Nothing
 * about a manual order is kept in the browser.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { rankTicketGroups } from '@/lib/actions/ticket-actions'
import { compareTicketRank, edgePlacement } from '@/lib/ticket-order'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, SprintSummary, TicketWithRelations } from '@/types'

export type EdgePosition = 'top' | 'bottom'

type EdgePlacement = NonNullable<ReturnType<typeof edgePlacement>>

function selectedTickets(
  columns: ReadonlyArray<ColumnWithTickets>,
  ticketIds: readonly string[],
): TicketWithRelations[] {
  const wanted = new Set(ticketIds)
  return columns
    .flatMap((column) => column.tickets)
    .filter((ticket) => wanted.has(ticket.id))
    .sort(compareTicketRank)
}

/** The columns that hold the given tickets, in board order: what the board's heading names. */
export function columnsOfTickets(
  columns: ReadonlyArray<ColumnWithTickets>,
  ticketIds: readonly string[],
): ColumnWithTickets[] {
  const wanted = new Set(ticketIds)
  return [...columns]
    .sort((a, b) => a.order - b.order)
    .filter((column) => column.tickets.some((ticket) => wanted.has(ticket.id)))
}

/**
 * Board: one placement per column that holds selected cards, each putting
 * them directly above the first (or below the last) other card of that column
 * that is in the same sprint, which are the cards the board shows.
 */
export function columnEdgePlacements(
  columns: ReadonlyArray<ColumnWithTickets>,
  ticketIds: readonly string[],
  position: EdgePosition,
): EdgePlacement[] {
  const wanted = new Set(ticketIds)
  const placements: EdgePlacement[] = []
  for (const column of columnsOfTickets(columns, ticketIds)) {
    const sprintIds = new Set(
      column.tickets.filter((t) => wanted.has(t.id)).map((t) => t.sprintId ?? null),
    )
    for (const sprintId of sprintIds) {
      const shown = column.tickets
        .filter((t) => (t.sprintId ?? null) === sprintId)
        .sort(compareTicketRank)
      const placement = edgePlacement(shown, wanted, position)
      if (placement) placements.push(placement)
    }
  }
  return placements
}

export interface SectionEdgePlan {
  /** The selected tickets that are in another section and join this one, by rank */
  joining: TicketWithRelations[]
  /** Where all the selected tickets rank; null when there is nothing to change */
  placement: EdgePlacement | null
}

/**
 * Table: every selected ticket goes to the top (or bottom) of the section
 * `targetSprintId` (null: the backlog), in the order they rank now.
 */
export function planSectionEdge(
  columns: ReadonlyArray<ColumnWithTickets>,
  ticketIds: readonly string[],
  targetSprintId: string | null,
  position: EdgePosition,
): SectionEdgePlan {
  const selected = selectedTickets(columns, ticketIds)
  const moving = new Set(selected.map((t) => t.id))
  const section = columns
    .flatMap((column) => column.tickets)
    .filter((t) => (t.sprintId ?? null) === targetSprintId)
    .sort(compareTicketRank)
  const joining = selected.filter((t) => (t.sprintId ?? null) !== targetSprintId)

  // Nobody joins: a reorder of the section, nothing to do if they are there already
  if (joining.length === 0) {
    return { joining, placement: edgePlacement(section, moving, position) }
  }

  const others = section.filter((t) => !moving.has(t.id))
  const neighbour = position === 'top' ? others[0] : others[others.length - 1]
  if (!neighbour) return { joining, placement: null }
  const ticketIdsByRank = selected.map((t) => t.id)
  return {
    joining,
    placement:
      position === 'top'
        ? { ticketIds: ticketIdsByRank, beforeTicketId: neighbour.id }
        : { ticketIds: ticketIdsByRank, afterTicketId: neighbour.id },
  }
}

export interface EdgeSection {
  sprintId: string | null
  name: string
  status: SprintSummary['status'] | null
}

/**
 * The sections the table's Move menu offers: the active sprint, any other
 * sprint that holds a selected ticket, and the backlog (always last).
 */
export function edgeSections(
  sprints: ReadonlyArray<Pick<SprintSummary, 'id' | 'name' | 'status'>>,
  selected: ReadonlyArray<Pick<TicketWithRelations, 'sprintId'>>,
): EdgeSection[] {
  const holding = new Set(selected.map((t) => t.sprintId).filter((id) => id != null))
  const offered = sprints.filter((sprint) => sprint.status === 'active' || holding.has(sprint.id))
  return [
    ...offered
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active'))
      .map((sprint) => ({ sprintId: sprint.id, name: sprint.name, status: sprint.status })),
    { sprintId: null, name: 'Backlog', status: null },
  ]
}

export interface SendToColumnEdgeParams {
  projectId: string
  ticketIds: string[]
  position: EdgePosition
  tabId: string
}

/**
 * Board: send each card to the top (or bottom) of its column. One undo entry,
 * one request.
 *
 * @returns false when the server refused and the board was rolled back
 */
export async function sendTicketsToColumnEdge({
  projectId,
  ticketIds,
  position,
  tabId,
}: SendToColumnEdgeParams): Promise<boolean> {
  const columns = useBoardStore.getState().getColumns(projectId)
  return rankTicketGroups({
    projectId,
    placements: columnEdgePlacements(columns, ticketIds, position),
    tabId,
    options: { undo: true },
  })
}

export interface SendToSectionEdgeParams extends SendToColumnEdgeParams {
  /** The section to send the tickets to; null: the backlog */
  targetSprintId: string | null
  targetSprintName: string
  /** The sprint as the tickets carry it, for the optimistic update */
  targetSprint?: TicketWithRelations['sprint']
}

/**
 * Table: send the tickets to the top (or bottom) of a section. Tickets of
 * another section join it (undone as a sprint change); a reorder within the
 * section is undone as a move.
 *
 * @returns false when the server refused the ranks and the board was rolled back
 */
export async function sendTicketsToSectionEdge({
  projectId,
  ticketIds,
  targetSprintId,
  targetSprintName,
  targetSprint = null,
  position,
  tabId,
}: SendToSectionEdgeParams): Promise<boolean> {
  const board = useBoardStore.getState()
  const { joining, placement } = planSectionEdge(
    board.getColumns(projectId),
    ticketIds,
    targetSprintId,
    position,
  )

  if (joining.length > 0) {
    board.updateTickets(
      projectId,
      joining.map((ticket) => ({
        ticketId: ticket.id,
        updates: { sprintId: targetSprintId, sprint: targetSprint },
      })),
    )

    const fromNames = [...new Set(joining.map((ticket) => ticket.sprint?.name ?? 'Backlog'))]
    useUndoStore.getState().pushSprintMove(
      projectId,
      joining.map((ticket) => ({
        ticketId: ticket.id,
        fromSprintId: ticket.sprintId,
        toSprintId: targetSprintId,
      })),
      fromNames.length === 1 ? fromNames[0] : 'multiple locations',
      targetSprintName,
    )
  }

  // Optimistic now; the request goes out with the sprint changes
  const ranked = placement
    ? rankTicketGroups({
        projectId,
        placements: [placement],
        tabId,
        options: { undo: joining.length === 0 },
      })
    : Promise.resolve(true)

  for (const ticket of joining) {
    await updateTicketAPI(projectId, ticket.id, { sprintId: targetSprintId })
  }
  return ranked
}
