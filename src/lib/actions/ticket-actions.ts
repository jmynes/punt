/**
 * Unified ticket action layer.
 *
 * All UI surfaces (drag, context menu, keyboard, drawer) call these functions
 * for ticket mutations. Each action handles:
 * - Optimistic store update
 * - Resolution auto-coupling (client-side)
 * - Undo registration
 * - API persistence (batch for multi-ticket)
 * - Error rollback: only what the failed action changed is taken back, on
 *   the board as it is by then (rollback.ts), and its undo entry is dropped
 */

import { keepActivityTokens } from '@/lib/actions/activity-tokens'
import { changedPositions } from '@/lib/actions/column-restore'
import { rollbackEdits, rollbackPlaces } from '@/lib/actions/rollback'
import {
  applyServerCoupling,
  correctEditEntry,
  type ShownCoupling,
  shownCoupling,
} from '@/lib/actions/server-coupling'
import { effectiveTicketChanges, placesForEdits } from '@/lib/actions/ticket-edits'
import { lastRegistered } from '@/lib/actions/undo-failure'
import { apiFetch } from '@/lib/base-path'
import { landingPlacement } from '@/lib/board-drop'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { isCompletedColumn } from '@/lib/sprint-utils'
import { toUpdateTicketInput } from '@/lib/ticket-mutations'
import { placementAtIndex, type TicketPlacement } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

// ─── Types ───────────────────────────────────────────────────────────────────

export interface TicketActionOptions {
  /** Register undo entry (default: true) */
  undo?: boolean
  /** Apply optimistic store update (default: true) */
  optimistic?: boolean
  /** Show toast notification (default: true) */
  toast?: boolean
}

interface MoveTicketsParams {
  projectId: string
  ticketIds: string[]
  toColumnId: string
  toIndex?: number
  tabId: string
  options?: TicketActionOptions
}

interface UpdateTicketsParams {
  projectId: string
  updates: Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
  tabId: string
  options?: TicketActionOptions
}

interface ReorderTicketsParams {
  projectId: string
  columnId: string
  ticketIds: string[]
  targetIndex: number
  tabId: string
  options?: TicketActionOptions
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function snapshotColumns(projectId: string): ColumnWithTickets[] {
  return useBoardStore
    .getState()
    .getColumns(projectId)
    .map((col) => ({
      ...col,
      tickets: col.tickets.map((t) => ({ ...t })),
    }))
}

/** A ticket the server knows: not one that is still being created or pasted. */
function isSavedTicketId(id: string): boolean {
  return !id.startsWith('ticket-') && !id.startsWith('temp-')
}

/** The action did not happen: there is nothing to undo. */
function dropEntry(entry: UndoEntry | undefined): void {
  if (entry) useUndoStore.getState().discardEntry(entry)
}

/** Demo mode keeps tickets in localStorage: store what the placement changed. */
function persistPositionsToDemoStorage(
  projectId: string,
  before: ColumnWithTickets[],
  after: ColumnWithTickets[],
): void {
  for (const { ticketId, columnId, order } of changedPositions(before, after)) {
    demoStorage.updateTicket(projectId, ticketId, { columnId, order })
  }
}

/**
 * Send one placement to the server, which computes every position
 * (src/lib/ticket-positions.ts). One ticket goes through the ticket's own
 * PATCH (own-ticket permission applies), several through the batch PATCH.
 * Tickets the server does not know yet are left out.
 */
async function persistPlacement(
  projectId: string,
  placement: TicketPlacement,
  tabId: string,
  failureMessage: string,
): Promise<unknown> {
  if (isDemoMode()) return null
  const ticketIds = placement.ticketIds.filter(isSavedTicketId)
  if (ticketIds.length === 0) return null

  const { columnId, beforeTicketId, afterTicketId } = placement
  const where = {
    ...(beforeTicketId !== undefined && { beforeTicketId }),
    ...(afterTicketId !== undefined && { afterTicketId }),
  }
  const headers = { 'Content-Type': 'application/json', 'X-Tab-Id': tabId }

  const response =
    ticketIds.length === 1
      ? await apiFetch(`/api/projects/${projectId}/tickets/${ticketIds[0]}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({ ...(columnId !== undefined && { columnId }), ...where }),
        })
      : await apiFetch(`/api/projects/${projectId}/tickets`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify({
            ticketIds,
            ...(columnId !== undefined && { toColumnId: columnId }),
            ...where,
          }),
        })
  if (!response.ok) throw new Error(failureMessage)
  // The answer names the history the move wrote (activity-tokens.ts)
  return response.json().catch(() => null)
}

// ─── moveTickets ─────────────────────────────────────────────────────────────

/**
 * Move tickets to a different column.
 * Handles: optimistic update, resolution auto-coupling, undo, batch API, error rollback.
 * Used by: drag-and-drop, context menu "Send to", keyboard left/right.
 */
export async function moveTickets({
  projectId,
  ticketIds,
  toColumnId,
  toIndex,
  tabId,
  options: { undo = true, optimistic = true, toast = true } = {},
}: MoveTicketsParams): Promise<void> {
  const board = useBoardStore.getState()
  const columns = board.getColumns(projectId)

  // 1. Snapshot for rollback
  const beforeColumns = snapshotColumns(projectId)

  // Find target column
  const targetColumn = columns.find((c) => c.id === toColumnId)
  if (!targetColumn) return

  // Collect tickets being moved
  const allTickets = columns.flatMap((c) => c.tickets)
  const movingTickets = ticketIds
    .map((id) => allTickets.find((t) => t.id === id))
    .filter((t): t is TicketWithRelations => t != null)

  // Nothing comes from another column: not a move (a reorder is its own action)
  const fromElsewhere = movingTickets.filter((t) => t.columnId !== toColumnId)
  if (fromElsewhere.length === 0) return

  // A drop at a position gathers every selected card there, the ones that
  // are in the target column already included. A status change without a
  // position (context menu, keyboard) leaves those where they are. The cards
  // land together in the order the board shows them (leftmost column first,
  // then top to bottom), whatever order they were selected in.
  //
  // Where they go is named by the neighbouring card: the store applies this
  // placement now and the server applies the same one, so both end up with
  // the same positions (src/lib/ticket-order.ts). `toIndex` counts the cards
  // of the target column that are not being moved; without it: the bottom.
  // The rule is shared with the table views: src/lib/board-drop.ts.
  const lists = [...columns].sort((a, b) => a.order - b.order)
  const landingIds = (toIndex === undefined ? fromElsewhere : movingTickets).map((t) => t.id)
  const insertIndex = toIndex ?? targetColumn.tickets.length
  const placement: TicketPlacement = {
    ...landingPlacement(lists, landingIds, toColumnId, insertIndex),
    columnId: toColumnId,
  }
  const serverPlacement: TicketPlacement = {
    ...landingPlacement(lists, landingIds, toColumnId, insertIndex, isSavedTicketId),
    columnId: toColumnId,
  }
  const actuallyMoving = placement.ticketIds
    .map((id) => movingTickets.find((t) => t.id === id))
    .filter((t): t is TicketWithRelations => t != null)

  // Column names for undo toast
  const fromColumnId = fromElsewhere[0].columnId
  const fromColumn = columns.find((c) => c.id === fromColumnId)
  const fromColumnName = fromColumn?.name ?? 'Unknown'
  const toColumnName = targetColumn.name

  // 2. Optimistic store update
  if (optimistic) {
    board.placeTickets(projectId, placement)

    // Resolution auto-coupling: moving to/from Done column sets/clears resolution
    const targetIsDone = isCompletedColumn(targetColumn.name)
    const resolutionUpdates: Array<{ ticketId: string; changes: Partial<TicketWithRelations> }> = []
    for (const ticket of actuallyMoving) {
      const sourceCol = columns.find((c) => c.id === ticket.columnId)
      const sourceIsDone = sourceCol ? isCompletedColumn(sourceCol.name) : false
      if (targetIsDone && !ticket.resolution) {
        resolutionUpdates.push({
          ticketId: ticket.id,
          changes: { resolution: 'Done', resolvedAt: new Date() },
        })
      } else if (!targetIsDone && sourceIsDone && ticket.resolution) {
        resolutionUpdates.push({
          ticketId: ticket.id,
          changes: { resolution: null, resolvedAt: null },
        })
      }
    }
    if (resolutionUpdates.length > 0) {
      const updatedBoard = useBoardStore.getState()
      for (const { ticketId, changes } of resolutionUpdates) {
        updatedBoard.updateTicket(projectId, ticketId, changes)
      }
    }

    // Persist to demoStorage (optimistic store is updated, now sync localStorage)
    if (isDemoMode()) {
      // Every ticket whose column or rank changed, not only the moved ones
      persistPositionsToDemoStorage(
        projectId,
        beforeColumns,
        useBoardStore.getState().getColumns(projectId),
      )
      if (resolutionUpdates.length > 0) {
        for (const { ticketId, changes } of resolutionUpdates) {
          demoStorage.updateTicket(projectId, ticketId, changes)
        }
      }
    }
  }

  const afterColumns = snapshotColumns(projectId)

  // 3. Build moves array for undo
  const moves = actuallyMoving.map((ticket) => ({
    ticketId: ticket.id,
    fromColumnId: ticket.columnId,
    toColumnId,
  }))

  // 4. Undo registration
  let entry: UndoEntry | undefined
  if (undo) {
    useUndoStore
      .getState()
      .pushMove(projectId, moves, fromColumnName, toColumnName, beforeColumns, afterColumns)
    entry = lastRegistered()
  }

  // 5. Toast
  if (toast) {
    showUndoRedoToast('success', {
      title:
        actuallyMoving.length === 1
          ? `Moved ticket to ${toColumnName}`
          : `Moved ${actuallyMoving.length} tickets to ${toColumnName}`,
      description: `From ${fromColumnName}`,
    })
  }

  // 6. API persistence: one request; the server computes the positions
  try {
    const answer = await persistPlacement(
      projectId,
      serverPlacement,
      tabId,
      actuallyMoving.length === 1 ? 'Failed to move ticket' : 'Failed to move tickets',
    )
    // Undo takes the history of the move with it
    keepActivityTokens(entry, answer)
  } catch (err) {
    // 7. Error rollback: the moved tickets go back, nothing else changes
    if (optimistic) {
      rollbackPlaces(projectId, beforeColumns, afterColumns, placement.ticketIds)
    }
    dropEntry(entry)
    showToast.error(err instanceof Error ? err.message : 'Failed to move tickets')
  }
}

// ─── updateTickets ───────────────────────────────────────────────────────────

/**
 * Update ticket fields (priority, type, sprint, assignee, resolution, etc.).
 * Handles: optimistic update, resolution auto-coupling, undo, API with activity capture, error rollback.
 * Used by: context menu field changes, bulk edit, keyboard shortcuts.
 *
 * The request carries the fields the user changed and nothing else. This tab
 * may not have seen yet what somebody else did to the ticket: sending the
 * column or the resolution it shows here "to be sure" would move the ticket
 * back or reopen it (PUNT-466). Resolution and status are coupled on the
 * server, for the ticket as it is stored; the board shows the coupled change
 * at once, as this tab expects it, and takes over the server's answer.
 */
export async function updateTickets({
  projectId,
  updates,
  tabId,
  options: { undo = true, optimistic = true, toast: _toast = false } = {},
}: UpdateTicketsParams): Promise<void> {
  const board = useBoardStore.getState()
  const columns = board.getColumns(projectId)

  // 1. Snapshot for rollback
  const beforeColumns = snapshotColumns(projectId)

  const allTickets = columns.flatMap((c) => c.tickets)
  const edits: Array<{
    ticketId: string
    before: TicketWithRelations
    after: TicketWithRelations
    /** What the user changed: what the server is sent */
    changes: Partial<TicketWithRelations>
    /** The same with resolution and status coupled: what the board shows */
    effective: Partial<TicketWithRelations>
    /** The status and resolution on the board once the edit is applied */
    shown: ShownCoupling | null
  }> = []

  for (const { ticketId, changes } of updates) {
    const ticket = allTickets.find((t) => t.id === ticketId)
    if (!ticket) continue

    // What the edit comes to once resolution and status are coupled
    const effective = effectiveTicketChanges(ticket, changes, columns)

    // 2. Optimistic store update
    if (optimistic) {
      board.updateTicket(projectId, ticketId, effective)
    }

    // Before/after for undo (full ticket snapshots)
    edits.push({
      ticketId,
      before: { ...ticket },
      after: { ...ticket, ...effective },
      changes,
      effective,
      shown: optimistic ? shownCoupling(projectId, ticketId) : null,
    })
  }

  if (edits.length === 0) return

  // Demo mode has no server to couple the fields: store what the board shows
  if (isDemoMode()) {
    for (const { ticketId, effective } of edits) {
      demoStorage.updateTicket(projectId, ticketId, effective)
    }
    // A coupled status change also gave ranks: the ticket's and its neighbours'
    persistPositionsToDemoStorage(
      projectId,
      beforeColumns,
      useBoardStore.getState().getColumns(projectId),
    )
  }

  // 3. Undo registration. The entry holds the tickets before and after; undo
  // writes back only the fields that differ (ticket-edits.ts). An edit that
  // moves a ticket to another column also remembers where it sat.
  const placesBefore = placesForEdits(edits, beforeColumns)
  let entry: UndoEntry | undefined
  if (undo) {
    useUndoStore.getState().pushUpdate(projectId, edits, false, placesBefore)
    entry = lastRegistered()
  }

  // 4. API persistence with activity capture
  let saved = 0
  try {
    for (const edit of edits) {
      if (!isDemoMode() && !edit.ticketId.startsWith('ticket-')) {
        // The user's change alone: never a field the user did not touch
        const body = toUpdateTicketInput(edit.changes)
        if (Object.keys(body).length > 0) {
          const response = await apiFetch(`/api/projects/${projectId}/tickets/${edit.ticketId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify(body),
          })
          if (!response.ok) throw new Error('Failed to update ticket')

          // What the server made of it: the status and resolution it coupled
          const answer = await savedTicket(response)
          applyServerCoupling(projectId, answer, edit.shown)
          // ...which undo has to know too, with the token that takes the
          // history of this edit back
          correctEditEntry(projectId, entry, answer)
          keepActivityTokens(entry, answer)
        }
      }
      saved++
    }
  } catch (err) {
    // 5. Error rollback. The edits before the refused one are saved and
    // stay; the refused one and the ones after it (never sent) are taken
    // back, each field on its own (rollback.ts).
    const notSaved = edits.slice(saved)
    if (optimistic) rollbackEdits(projectId, notSaved, placesBefore)
    if (entry?.action.type === 'update') {
      // Undo covers what happened: the saved edits, or nothing
      const failedIds = new Set(notSaved.map((edit) => edit.ticketId))
      entry.action.tickets = entry.action.tickets.filter((t) => !failedIds.has(t.ticketId))
      if (entry.action.tickets.length === 0) dropEntry(entry)
    }
    showToast.error(err instanceof Error ? err.message : 'Failed to update tickets')
  }
}

/** The ticket a PATCH answered with; null when the answer has no readable body. */
async function savedTicket(response: Response): Promise<TicketWithRelations | null> {
  try {
    return (await response.json()) as TicketWithRelations
  } catch {
    return null
  }
}

// ─── reorderTickets ──────────────────────────────────────────────────────────

/**
 * Reorder tickets within the same column.
 * Handles: optimistic update, undo, API persistence, error rollback.
 * Used by: drag reorder within column, keyboard up/down.
 */
export async function reorderTickets({
  projectId,
  columnId,
  ticketIds,
  targetIndex,
  tabId,
  options: { undo = true, optimistic = true, toast: _toast = false } = {},
}: ReorderTicketsParams): Promise<void> {
  const board = useBoardStore.getState()

  // 1. Snapshot
  const beforeColumns = snapshotColumns(projectId)

  // Where the tickets go, named by the neighbouring card. `targetIndex` is
  // the index one ticket ends up at; several land above the card that is at
  // that index now (see the board store's reorderTicket/reorderTickets).
  const column = beforeColumns.find((c) => c.id === columnId)
  const movingIds = column?.tickets.filter((t) => ticketIds.includes(t.id)).map((t) => t.id) ?? []
  const otherIds = column?.tickets.filter((t) => !ticketIds.includes(t.id)).map((t) => t.id) ?? []
  let index = targetIndex
  if (movingIds.length > 1) {
    const target = column?.tickets[targetIndex]
    index = target && !movingIds.includes(target.id) ? otherIds.indexOf(target.id) : otherIds.length
  }
  const serverPlacement = placementAtIndex(movingIds, undefined, otherIds, index, isSavedTicketId)

  // 2. Optimistic store update
  if (optimistic) {
    if (ticketIds.length === 1) {
      board.reorderTicket(projectId, columnId, ticketIds[0], targetIndex)
    } else {
      board.reorderTickets(projectId, columnId, ticketIds, targetIndex)
    }
  }

  // Persist reorder to demoStorage
  if (isDemoMode()) {
    persistPositionsToDemoStorage(
      projectId,
      beforeColumns,
      useBoardStore.getState().getColumns(projectId),
    )
  }

  const afterColumns = snapshotColumns(projectId)

  // 3. Undo registration
  let entry: UndoEntry | undefined
  if (undo) {
    const columnName = column?.name ?? 'Unknown'
    const moves = ticketIds.map((id) => ({
      ticketId: id,
      fromColumnId: columnId,
      toColumnId: columnId,
    }))
    useUndoStore
      .getState()
      .pushMove(projectId, moves, columnName, columnName, beforeColumns, afterColumns)
    entry = lastRegistered()
  }

  // 4. API persistence: one request naming the neighbour; the server
  // renumbers the tickets in between
  try {
    if (
      serverPlacement.beforeTicketId !== undefined ||
      serverPlacement.afterTicketId !== undefined
    ) {
      await persistPlacement(
        projectId,
        serverPlacement,
        tabId,
        movingIds.length === 1 ? 'Failed to reorder ticket' : 'Failed to reorder tickets',
      )
    }
  } catch (err) {
    if (optimistic) rollbackPlaces(projectId, beforeColumns, afterColumns, ticketIds)
    dropEntry(entry)
    showToast.error(err instanceof Error ? err.message : 'Failed to reorder tickets')
  }
}

// ─── rankTickets ─────────────────────────────────────────────────────────────

interface RankTicketsParams {
  projectId: string
  /** The tickets to place, in the order they should end up in */
  ticketIds: string[]
  /** The ticket to land directly above (in any column) */
  beforeTicketId?: string
  /** The ticket to land directly below (in any column) */
  afterTicketId?: string
  tabId: string
  options?: RankActionOptions
}

type RankActionOptions = Pick<TicketActionOptions, 'optimistic' | 'undo'> & {
  /**
   * The undo entry restores the rank and leaves the column alone: for the
   * table views, where the status of a row may have changed since
   */
  rankOnly?: boolean
}

/**
 * Change where tickets rank without changing their column: a reorder in the
 * sprint and backlog tables, which list tickets of every column by the same
 * rank the board orders its columns by.
 * Handles: optimistic update, API persistence, error rollback.
 *
 * @returns false when the server refused and the board was rolled back
 */
export async function rankTickets({
  projectId,
  ticketIds,
  beforeTicketId,
  afterTicketId,
  tabId,
  options,
}: RankTicketsParams): Promise<boolean> {
  if (ticketIds.length === 0) return true
  if (beforeTicketId === undefined && afterTicketId === undefined) return true

  return rankTicketGroups({
    projectId,
    placements: [
      { ticketIds, ...(beforeTicketId !== undefined ? { beforeTicketId } : { afterTicketId }) },
    ],
    tabId,
    options,
  })
}

interface RankTicketGroupsParams {
  projectId: string
  /**
   * Groups of tickets, each with the ticket it lands directly above
   * (`beforeTicketId`) or below (`afterTicketId`). Applied in order, each on
   * the result of the one before; none changes a column.
   */
  placements: Array<Pick<TicketPlacement, 'ticketIds' | 'beforeTicketId' | 'afterTicketId'>>
  tabId: string
  options?: RankActionOptions
}

/**
 * Several rank changes as one action: "send to top/bottom" for tickets of
 * more than one list.
 * Handles: optimistic update, undo (off unless asked for), API persistence in
 * one request, error rollback.
 *
 * @returns false when the server refused and the board was rolled back
 */
export async function rankTicketGroups({
  projectId,
  placements: requested,
  tabId,
  options: { optimistic = true, undo = false, rankOnly = false } = {},
}: RankTicketGroupsParams): Promise<boolean> {
  const placements = requested.filter(
    (placement) =>
      placement.ticketIds.length > 0 &&
      (placement.beforeTicketId !== undefined || placement.afterTicketId !== undefined),
  )
  if (placements.length === 0) return true

  const beforeColumns = snapshotColumns(projectId)

  if (optimistic) {
    useBoardStore.getState().placeTickets(projectId, placements)
  }
  const afterColumns = snapshotColumns(projectId)

  const named = new Set(placements.flatMap((placement) => placement.ticketIds))
  let entry: UndoEntry | undefined
  if (undo) {
    // Registered like a reorder: undo and redo restore the snapshot and send
    // each ticket back next to its neighbour (column-restore.ts)
    const moved = changedPositions(beforeColumns, afterColumns).filter((ticket) =>
      named.has(ticket.ticketId),
    )
    if (moved.length > 0) {
      const columnNames = [
        ...new Set(
          moved.map(
            (ticket) => beforeColumns.find((c) => c.id === ticket.columnId)?.name ?? 'Unknown',
          ),
        ),
      ]
      const label = columnNames.length === 1 ? columnNames[0] : 'multiple columns'
      useUndoStore.getState().pushMove(
        projectId,
        moved.map(({ ticketId, columnId }) => ({
          ticketId,
          fromColumnId: columnId,
          toColumnId: columnId,
        })),
        label,
        label,
        beforeColumns,
        afterColumns,
        false,
        rankOnly,
      )
      entry = lastRegistered()
    }
  }

  if (isDemoMode()) {
    persistPositionsToDemoStorage(projectId, beforeColumns, afterColumns)
    return true
  }

  // A ticket or neighbour that is not saved yet cannot be named to the server
  const sendable = placements
    .map((placement) => ({
      ...placement,
      ticketIds: placement.ticketIds.filter(isSavedTicketId),
    }))
    .filter(
      (placement) =>
        placement.ticketIds.length > 0 &&
        isSavedTicketId(placement.beforeTicketId ?? placement.afterTicketId ?? ''),
    )
  if (sendable.length === 0) return true

  const failureMessage =
    sendable.length === 1 && sendable[0].ticketIds.length === 1
      ? 'Failed to reorder ticket'
      : 'Failed to reorder tickets'
  try {
    if (sendable.length === 1) {
      await persistPlacement(projectId, sendable[0], tabId, failureMessage)
    } else {
      // One request, one transaction: all groups or none
      const response = await apiFetch(`/api/projects/${projectId}/tickets`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
        body: JSON.stringify({ placements: sendable }),
      })
      if (!response.ok) throw new Error(failureMessage)
    }
    return true
  } catch (err) {
    if (optimistic) {
      // The ranks go back; a status somebody changed meanwhile stays
      rollbackPlaces(projectId, beforeColumns, afterColumns, [...named], { rankOnly: true })
    }
    dropEntry(entry)
    showToast.error(err instanceof Error ? err.message : 'Failed to reorder tickets')
    return false
  }
}
