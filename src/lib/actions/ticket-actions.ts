/**
 * Unified ticket action layer.
 *
 * All UI surfaces (drag, context menu, keyboard, drawer) call these functions
 * for ticket mutations. Each action handles:
 * - Optimistic store update
 * - Resolution auto-coupling (client-side)
 * - Undo registration
 * - API persistence (batch for multi-ticket)
 * - Error rollback
 */

import { changedPositions } from '@/lib/actions/column-restore'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { isCompletedColumn } from '@/lib/sprint-utils'
import { toUpdateTicketInput } from '@/lib/ticket-mutations'
import { placementAtIndex, type TicketPlacement } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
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
): Promise<void> {
  if (isDemoMode()) return
  const ticketIds = placement.ticketIds.filter(isSavedTicketId)
  if (ticketIds.length === 0) return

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

  const insertIndex =
    toIndex ?? targetColumn.tickets.filter((t) => !ticketIds.includes(t.id)).length

  // Collect tickets being moved
  const allTickets = columns.flatMap((c) => c.tickets)
  const movingTickets = ticketIds
    .map((id) => allTickets.find((t) => t.id === id))
    .filter((t): t is TicketWithRelations => t != null)

  // Filter out tickets already in target column. The rest land together in
  // the order the board shows them (leftmost column first, then top to bottom),
  // whatever order they were selected in.
  const displayIndex = new Map(
    [...columns]
      .sort((a, b) => a.order - b.order)
      .flatMap((c) => c.tickets)
      .map((t, index) => [t.id, index]),
  )
  const actuallyMoving = movingTickets
    .filter((t) => t.columnId !== toColumnId)
    .sort((a, b) => (displayIndex.get(a.id) ?? 0) - (displayIndex.get(b.id) ?? 0))
  if (actuallyMoving.length === 0) return

  // Where they go, named by the neighbouring card: the store applies this
  // placement now and the server applies the same one, so both end up with
  // the same positions (src/lib/ticket-order.ts)
  const movingIds = actuallyMoving.map((t) => t.id)
  const targetIds = targetColumn.tickets.map((t) => t.id)
  const placement = placementAtIndex(movingIds, toColumnId, targetIds, insertIndex)
  const serverPlacement = placementAtIndex(
    movingIds,
    toColumnId,
    targetIds,
    insertIndex,
    isSavedTicketId,
  )

  // Column names for undo toast
  const fromColumnId = actuallyMoving[0].columnId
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
  if (undo) {
    useUndoStore
      .getState()
      .pushMove(projectId, moves, fromColumnName, toColumnName, beforeColumns, afterColumns)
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
    await persistPlacement(
      projectId,
      serverPlacement,
      tabId,
      actuallyMoving.length === 1 ? 'Failed to move ticket' : 'Failed to move tickets',
    )
  } catch (err) {
    // 7. Error rollback
    if (optimistic) {
      useBoardStore.getState().setColumns(projectId, beforeColumns)
    }
    showToast.error(err instanceof Error ? err.message : 'Failed to move tickets')
  }
}

// ─── updateTickets ───────────────────────────────────────────────────────────

/**
 * Update ticket fields (priority, type, sprint, assignee, resolution, etc.).
 * Handles: optimistic update, resolution auto-coupling, undo, API with activity capture, error rollback.
 * Used by: context menu field changes, drawer saves, keyboard shortcuts.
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
  const undoItems: Array<{
    ticketId: string
    before: TicketWithRelations
    after: TicketWithRelations
  }> = []

  for (const { ticketId, changes } of updates) {
    const ticket = allTickets.find((t) => t.id === ticketId)
    if (!ticket) continue

    // Compute resolution coupling
    const effectiveChanges = { ...changes }

    // Column change -> auto-couple resolution
    if ('columnId' in effectiveChanges && effectiveChanges.columnId) {
      const targetCol = columns.find((c) => c.id === effectiveChanges.columnId)
      if (targetCol) {
        const targetIsDone = isCompletedColumn(targetCol.name)
        if (targetIsDone && !ticket.resolution && !('resolution' in effectiveChanges)) {
          effectiveChanges.resolution = 'Done'
          effectiveChanges.resolvedAt = new Date()
        } else if (!targetIsDone && ticket.resolution && !('resolution' in effectiveChanges)) {
          effectiveChanges.resolution = null
          effectiveChanges.resolvedAt = null
        }
      }
    }

    // Resolution set without column change -> auto-move to done column
    if (
      'resolution' in effectiveChanges &&
      effectiveChanges.resolution &&
      !('columnId' in effectiveChanges)
    ) {
      const currentCol = columns.find((c) => c.tickets.some((t) => t.id === ticketId))
      if (currentCol && !isCompletedColumn(currentCol.name)) {
        const doneCol = columns.find((c) => isCompletedColumn(c.name))
        if (doneCol) {
          effectiveChanges.columnId = doneCol.id
        }
      }
    }

    // Resolution change -> update resolvedAt
    if ('resolution' in effectiveChanges) {
      if (effectiveChanges.resolution && !ticket.resolution) {
        effectiveChanges.resolvedAt = effectiveChanges.resolvedAt ?? new Date()
      } else if (effectiveChanges.resolution === null && ticket.resolution) {
        effectiveChanges.resolvedAt = null
      }
    }

    // Build before/after for undo (full ticket snapshots)
    const afterTicket = { ...ticket, ...effectiveChanges }
    undoItems.push({
      ticketId,
      before: { ...ticket },
      after: afterTicket,
    })

    // 2. Optimistic store update
    if (optimistic) {
      board.updateTicket(projectId, ticketId, effectiveChanges)
    }
  }

  if (undoItems.length === 0) return

  // Persist to demoStorage
  if (isDemoMode()) {
    for (const { ticketId, after } of undoItems) {
      const original = updates.find((u) => u.ticketId === ticketId)
      if (original) {
        // Build effective changes including auto-coupled fields
        const effectiveChanges = { ...original.changes }
        if ('resolution' in after && !('resolution' in original.changes)) {
          effectiveChanges.resolution = after.resolution
          effectiveChanges.resolvedAt = after.resolvedAt
        }
        if ('columnId' in after && !('columnId' in original.changes)) {
          effectiveChanges.columnId = after.columnId
        }
        if ('resolvedAt' in after && !('resolvedAt' in original.changes)) {
          effectiveChanges.resolvedAt = after.resolvedAt
        }
        demoStorage.updateTicket(projectId, ticketId, effectiveChanges)
      }
    }
  }

  // 3. Undo registration
  if (undo) {
    useUndoStore.getState().pushUpdate(projectId, undoItems)
  }

  // 4. API persistence with activity capture
  try {
    for (const item of undoItems) {
      if (isDemoMode() || item.ticketId.startsWith('ticket-')) continue

      const apiUpdates = toUpdateTicketInput(item.after)
      // Filter to only changed fields
      const changedFields: Record<string, unknown> = {}
      const original = updates.find((u) => u.ticketId === item.ticketId)
      if (original) {
        // Send the effective changes (including auto-coupled fields)
        const effectiveChanges = { ...original.changes }
        // Add any auto-coupled fields from the after state
        if ('resolution' in item.after && !('resolution' in original.changes)) {
          effectiveChanges.resolution = item.after.resolution
          effectiveChanges.resolvedAt = item.after.resolvedAt
        }
        if ('columnId' in item.after && !('columnId' in original.changes)) {
          effectiveChanges.columnId = item.after.columnId
        }
        if ('resolvedAt' in item.after && !('resolvedAt' in original.changes)) {
          effectiveChanges.resolvedAt = item.after.resolvedAt
        }
        const filteredUpdates = toUpdateTicketInput(effectiveChanges)
        Object.assign(changedFields, filteredUpdates)
      }

      const response = await apiFetch(`/api/projects/${projectId}/tickets/${item.ticketId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
        body: JSON.stringify(Object.keys(changedFields).length > 0 ? changedFields : apiUpdates),
      })
      if (!response.ok) throw new Error('Failed to update ticket')
    }
  } catch (err) {
    // 5. Error rollback
    if (optimistic) {
      useBoardStore.getState().setColumns(projectId, beforeColumns)
    }
    showToast.error(err instanceof Error ? err.message : 'Failed to update tickets')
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
    if (optimistic) {
      useBoardStore.getState().setColumns(projectId, beforeColumns)
    }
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
  options?: Pick<TicketActionOptions, 'optimistic' | 'undo'>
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
  options?: Pick<TicketActionOptions, 'optimistic' | 'undo'>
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
  options: { optimistic = true, undo = false } = {},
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

  if (undo) {
    // Registered like a reorder: undo and redo restore the snapshot and send
    // each ticket back next to its neighbour (column-restore.ts)
    const named = new Set(placements.flatMap((placement) => placement.ticketIds))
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
      )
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
      useBoardStore.getState().setColumns(projectId, beforeColumns)
    }
    showToast.error(err instanceof Error ? err.message : 'Failed to reorder tickets')
    return false
  }
}
