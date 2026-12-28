/**
 * Field edits of tickets, and taking them back.
 *
 * An `update` undo entry holds each edited ticket as it was before and after
 * the edit. Undo and redo must change only what the edit changed: writing the
 * whole earlier ticket back would also move it to the rank it had then and
 * overwrite every field somebody changed in the meantime. So the fields that
 * differ between the two snapshots are worked out here (`editedFields`), and
 * only those go to the store and to the server, with their previous values
 * (undo) or their edited values (redo).
 *
 * An edit that changed the ticket's column (a status change, or a resolution
 * that moved it to Done) is also a move: undo returns the ticket to the place
 * it had, named by the ticket it sat next to (`column-restore.ts`), never by a
 * position number.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import {
  boardPlaces,
  buildColumnRestoreUpdates,
  changedPositions,
  hasRestorePosition,
  type RestorePosition,
  restorePlacement,
} from '@/lib/actions/column-restore'
import type { BoardPlaces } from '@/lib/actions/types'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { isCompletedColumn } from '@/lib/sprint-utils'
import { toUpdateTicketInput } from '@/lib/ticket-mutations'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

/** A ticket of an `update` undo entry: as it was before and after the edit. */
export interface EditedTicket {
  ticketId: string
  before: TicketWithRelations
  after: TicketWithRelations
}

/**
 * What an edit comes to once resolution and status are coupled, the way the
 * server couples them for the same request (`resolveResolutionColumnCoupling`):
 *
 *   - a move to a Done column sets the resolution "Done", a move out of one
 *     clears it;
 *   - a resolution set on a ticket outside Done moves it to the Done column;
 *   - `resolvedAt` follows the resolution.
 *
 * The optimistic update, the request and the undo entry all use the result,
 * so undo takes back the coupled changes too.
 */
export function effectiveTicketChanges(
  ticket: TicketWithRelations,
  changes: Partial<TicketWithRelations>,
  columns: ColumnWithTickets[],
): Partial<TicketWithRelations> {
  const effective = { ...changes }

  // Column change -> auto-couple resolution
  if ('columnId' in effective && effective.columnId) {
    const targetCol = columns.find((c) => c.id === effective.columnId)
    if (targetCol) {
      const targetIsDone = isCompletedColumn(targetCol.name)
      if (targetIsDone && !ticket.resolution && !('resolution' in effective)) {
        effective.resolution = 'Done'
        effective.resolvedAt = new Date()
      } else if (!targetIsDone && ticket.resolution && !('resolution' in effective)) {
        effective.resolution = null
        effective.resolvedAt = null
      }
    }
  }

  // Resolution set without column change -> auto-move to done column
  if ('resolution' in effective && effective.resolution && !('columnId' in effective)) {
    const currentCol = columns.find((c) => c.tickets.some((t) => t.id === ticket.id))
    if (currentCol && !isCompletedColumn(currentCol.name)) {
      const doneCol = columns.find((c) => isCompletedColumn(c.name))
      if (doneCol) {
        effective.columnId = doneCol.id
      }
    }
  }

  // Resolution change -> update resolvedAt
  if ('resolution' in effective) {
    if (effective.resolution && !ticket.resolution) {
      effective.resolvedAt = effective.resolvedAt ?? new Date()
    } else if (effective.resolution === null && ticket.resolution) {
      effective.resolvedAt = null
    }
  }

  return effective
}

/**
 * Not fields of an edit: the server sets `updatedAt`, and `order` is the
 * ticket's rank, which only a placement may change (src/lib/ticket-order.ts).
 */
const NEVER_RESTORED = new Set(['id', 'projectId', 'number', 'createdAt', 'updatedAt', 'order'])

function timeOf(value: unknown): number {
  return value instanceof Date ? value.getTime() : new Date(String(value)).getTime()
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null || b == null) return a == null && b == null
  if (a instanceof Date || b instanceof Date) return timeOf(a) === timeOf(b)
  if (typeof a === 'object' && typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b)
  }
  return false
}

/**
 * The fields an edit changed, with the values that take the edit back
 * (`undo`) and the values that apply it again (`redo`). Fields the edit left
 * alone are not in either, whatever has happened to them since.
 */
export function editedFields(
  before: TicketWithRelations,
  after: TicketWithRelations,
): { undo: Partial<TicketWithRelations>; redo: Partial<TicketWithRelations> } {
  const was = before as unknown as Record<string, unknown>
  const is = after as unknown as Record<string, unknown>
  const undo: Record<string, unknown> = {}
  const redo: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
    if (NEVER_RESTORED.has(key) || sameValue(was[key], is[key])) continue
    undo[key] = was[key]
    redo[key] = is[key]
  }
  return { undo, redo }
}

/** The places to remember for an edit that moves a ticket to another column. */
export function placesForEdits(
  tickets: ReadonlyArray<Pick<EditedTicket, 'before' | 'after'>>,
  /** The board as it is before the edit is applied */
  boardBefore: ColumnWithTickets[],
): BoardPlaces | undefined {
  const movesColumn = tickets.some(({ before, after }) => before.columnId !== after.columnId)
  return movesColumn ? boardPlaces(boardBefore) : undefined
}

/**
 * Register an edit made outside the `updateTickets` action (the ticket
 * drawer saves through its own mutation) so that Ctrl+Z can take it back.
 * Call it before the edit is applied to the board store: an edit that changes
 * the column remembers where the ticket sat.
 */
export function recordTicketEdit(
  projectId: string,
  before: TicketWithRelations,
  changes: Partial<TicketWithRelations>,
): void {
  const tickets = [{ ticketId: before.id, before: { ...before }, after: { ...before, ...changes } }]
  useUndoStore
    .getState()
    .pushUpdate(
      projectId,
      tickets,
      false,
      placesForEdits(tickets, useBoardStore.getState().getColumns(projectId)),
    )
}

export interface EditRestoreStep {
  ticketId: string
  /** The fields to write; the server gets the ones it stores */
  fields: Partial<TicketWithRelations>
  /** For a ticket that returns to the column it was in: the ticket it sat next to */
  position: RestorePosition
}

/**
 * The steps that take edits back (`undo`) or apply them again (`redo`) on
 * `current`, the board as it is now. Tickets deleted since are left out.
 *
 * Undo of an edit that changed the column: those tickets come first, top
 * first, each with the neighbour it had in `placesBefore` (the board before
 * the edit). Without `placesBefore`, and on redo, a column change is a plain
 * status change: the ticket goes to the bottom of the column, as it did when
 * the edit was made.
 */
export function buildEditRestoreSteps(
  tickets: ReadonlyArray<EditedTicket>,
  direction: 'undo' | 'redo',
  current: BoardPlaces,
  placesBefore?: BoardPlaces,
): EditRestoreStep[] {
  const onBoard = new Set(current.flatMap((column) => column.tickets.map((t) => t.id)))
  const fieldsById = new Map<string, Partial<TicketWithRelations>>()
  for (const item of tickets) {
    if (!onBoard.has(item.ticketId)) continue
    const fields = editedFields(item.before, item.after)[direction]
    if (Object.keys(fields).length > 0) fieldsById.set(item.ticketId, fields)
  }

  const steps: EditRestoreStep[] = []
  if (direction === 'undo' && placesBefore) {
    const moved = [...fieldsById]
      .filter(([, fields]) => 'columnId' in fields)
      .map(([ticketId]) => ({ ticketId }))
    for (const { ticketId, position } of buildColumnRestoreUpdates(placesBefore, current, moved)) {
      const fields = fieldsById.get(ticketId)
      if (!fields) continue
      steps.push({ ticketId, fields, position })
      fieldsById.delete(ticketId)
    }
  }
  for (const [ticketId, fields] of fieldsById) {
    steps.push({ ticketId, fields, position: {} })
  }
  return steps
}

/** Apply the steps to the board store, in the order the server gets them. */
function applyEditRestoreSteps(projectId: string, steps: EditRestoreStep[]): void {
  const board = useBoardStore.getState()

  const placements = steps
    .filter((step) => hasRestorePosition(step.position))
    .map((step) => restorePlacement(step.ticketId, step.fields.columnId, step.position))
  if (placements.length > 0) board.placeTickets(projectId, placements)

  // One state change for all fields. A column change without a neighbour is
  // applied here: the store puts the ticket at the bottom, like the server.
  const updates = steps.flatMap(({ ticketId, fields, position }) => {
    const { columnId: _placed, ...rest } = fields
    const updates = hasRestorePosition(position) ? rest : fields
    return Object.keys(updates).length > 0 ? [{ ticketId, updates }] : []
  })
  if (updates.length > 0) board.updateTickets(projectId, updates)
}

async function persistEditRestoreSteps(
  projectId: string,
  steps: EditRestoreStep[],
  boardBefore: ColumnWithTickets[],
): Promise<void> {
  if (isDemoMode()) {
    const after = useBoardStore.getState().getColumns(projectId)
    for (const { ticketId, columnId, order } of changedPositions(boardBefore, after)) {
      demoStorage.updateTicket(projectId, ticketId, { columnId, order })
    }
    for (const { ticketId, fields } of steps) {
      const { columnId: _columnId, ...rest } = fields
      if (Object.keys(rest).length > 0) demoStorage.updateTicket(projectId, ticketId, rest)
    }
    return
  }

  // One after the other: a placement is made against the result of the last
  for (const { ticketId, fields, position } of steps) {
    const stored = Object.keys(toUpdateTicketInput(fields)).length > 0
    if (!stored && !hasRestorePosition(position)) continue
    await updateTicketAPI(projectId, ticketId, fields, position)
  }
}

export interface TicketEditRestore {
  /**
   * Where the tickets sat before this restore, when it moved one to another
   * column: what the undo entry of a redone edit has to remember
   */
  placesBefore: BoardPlaces | undefined
  /** Bring the server (or the demo data) to the same state */
  persist: () => Promise<void>
}

/**
 * Undo or redo of a field edit: write the fields the edit changed, and only
 * those, to the board store now and to the server with `persist()`.
 */
export function restoreTicketEdits(
  projectId: string,
  tickets: ReadonlyArray<EditedTicket>,
  direction: 'undo' | 'redo',
  /** The board before the edit, if the entry kept it (see `placesForEdits`) */
  placesBefore?: BoardPlaces,
): TicketEditRestore {
  const boardBefore = useBoardStore.getState().getColumns(projectId)
  const steps = buildEditRestoreSteps(tickets, direction, boardBefore, placesBefore)
  applyEditRestoreSteps(projectId, steps)

  return {
    placesBefore: steps.some((step) => 'columnId' in step.fields)
      ? boardPlaces(boardBefore)
      : undefined,
    persist: () => persistEditRestoreSteps(projectId, steps, boardBefore),
  }
}
