/**
 * Undo and redo of column changes: creating, editing (name, icon, colour) and
 * deleting a column. Called by the Ctrl+Z / Ctrl+Y handler (undo-dispatch.ts).
 *
 * Each step sends its requests to the server and resolves to whether they
 * were carried out; the caller holds the undo store's lock until then. A step
 * the server did not carry out leaves the stacks as they were when trying
 * again could work, drops the entry when it never can, and tells the user
 * which (undo-failure.ts). Either way the columns and tickets are fetched
 * again, so the board shows what is stored.
 */

import type { QueryClient } from '@tanstack/react-query'
import { showStoredBoard } from '@/lib/actions/show-stored'
import {
  carryOut,
  lastRegistered,
  redoFailure,
  settleFailure,
  undoFailure,
} from '@/lib/actions/undo-failure'
import { undoRequest } from '@/lib/actions/undo-request'
import { getDataProvider } from '@/lib/data-provider'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { getEffectiveDuration } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

type ActionOf<T extends UndoEntry['action']['type']> = Extract<UndoEntry['action'], { type: T }>

const columnsPath = (projectId: string) => `/api/projects/${projectId}/columns`
const columnPath = (projectId: string, columnId: string) => `${columnsPath(projectId)}/${columnId}`
const ticketPath = (projectId: string, ticketId: string) =>
  `/api/projects/${projectId}/tickets/${ticketId}`

/**
 * Show what is stored: after a step, and above all after one that failed
 * (the board then still shows the step; see show-stored.ts).
 */
function refresh(queryClient: QueryClient | undefined, projectId: string): Promise<void> {
  return showStoredBoard(queryClient, projectId, { columns: true })
}

/** Send tickets to a column. A ticket deleted since has nothing to move. */
async function moveTicketsTo(
  projectId: string,
  ticketIds: string[],
  columnOf: (ticketId: string) => string,
): Promise<void> {
  for (const ticketId of ticketIds) {
    await undoRequest(ticketPath(projectId, ticketId), 'PATCH', {
      body: { columnId: columnOf(ticketId) },
      failure: 'Failed to move a ticket back',
      goneIsFine: true,
    })
  }
}

/**
 * The column a step created on the server for an entry, kept while the step
 * is not finished: a retry after a later request failed goes on with that
 * column instead of creating a second one.
 */
const createdFor = new WeakMap<UndoEntry, { id: string; order: number }>()

/** Create the column of a step, or take the one an earlier try created. */
async function createColumnOnce(
  entry: UndoEntry,
  name: string,
): Promise<{ id: string; order: number; created: Record<string, unknown> | null }> {
  const earlier = createdFor.get(entry)
  if (earlier) return { ...earlier, created: null }
  const response = await undoRequest(columnsPath(entry.projectId), 'POST', {
    body: { name },
    failure: 'Failed to recreate column',
  })
  const created = (await response?.json()) as Record<string, unknown> & {
    id: string
    order: number
  }
  createdFor.set(entry, { id: created.id, order: created.order })
  return { id: created.id, order: created.order, created }
}

// ─── Create ──────────────────────────────────────────────────────────────────

/** Undo creating a column: its tickets go back where they came from, then it is deleted. */
export async function undoColumnCreate(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnCreate') return false
  const action = entry.action
  const { projectId } = entry
  const board = useBoardStore.getState()
  const columns = board.getColumns(projectId)
  const moved = action.movedTickets ?? []

  if (moved.length > 0) {
    const created = columns.find((c) => c.id === action.columnId)
    const movedIds = new Set(moved.map((t) => t.ticketId))
    board.setColumns(
      projectId,
      columns
        .map((c) => {
          if (c.id === action.columnId) {
            return { ...c, tickets: c.tickets.filter((t) => !movedIds.has(t.id)) }
          }
          const returning = moved
            .filter((t) => t.fromColumnId === c.id)
            .map((t) => created?.tickets.find((ticket) => ticket.id === t.ticketId))
            .filter((t): t is TicketWithRelations => t != null)
            .map((t) => ({ ...t, columnId: c.id }))
          return returning.length > 0 ? { ...c, tickets: [...c.tickets, ...returning] } : c
        })
        .filter((c) => c.id !== action.columnId),
    )
  } else {
    board.setColumns(
      projectId,
      columns.filter((c) => c.id !== action.columnId),
    )
  }
  useUndoStore.getState().pushRedo(entry)

  const saved = await carryOut(
    async () => {
      if (isDemoMode()) return
      const from = new Map(moved.map((t) => [t.ticketId, t.fromColumnId]))
      await moveTicketsTo(projectId, [...from.keys()], (id) => from.get(id) ?? '')
      await undoRequest(columnPath(projectId, action.columnId), 'DELETE', {
        failure: 'Failed to delete column',
        goneIsFine: true,
      })
    },
    undoFailure('Could not undo the column creation', entry),
  )

  if (saved) {
    showUndoRedoToast('success', {
      title: 'Column creation undone',
      description: `Removed "${action.columnName}"`,
      duration: 3000,
    })
  }
  await refresh(queryClient, projectId)
  return saved
}

/** Redo creating a column: a new column of that name, with the tickets it had taken. */
export async function redoColumnCreate(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnCreate') return false
  const action = entry.action
  const { projectId } = entry
  const moved = action.movedTickets ?? []

  try {
    let columnId: string
    if (isDemoMode()) {
      columnId = `column-${Date.now()}`
      const board = useBoardStore.getState()
      const columns = board.getColumns(projectId)
      board.setColumns(projectId, [
        ...columns,
        {
          id: columnId,
          name: action.columnName,
          icon: null,
          color: null,
          order: columns.length,
          projectId,
          tickets: [] as TicketWithRelations[],
        },
      ])
    } else {
      const column = await createColumnOnce(entry, action.columnName)
      columnId = column.id
      if (column.created) {
        const board = useBoardStore.getState()
        board.setColumns(projectId, [
          ...board.getColumns(projectId),
          { ...column.created, tickets: [] } as unknown as ReturnType<
            typeof board.getColumns
          >[number],
        ])
      }
      await moveTicketsTo(
        projectId,
        moved.map((t) => t.ticketId),
        () => columnId,
      )
      createdFor.delete(entry)
    }

    for (const ticket of moved) {
      useBoardStore
        .getState()
        .moveTicket(projectId, ticket.ticketId, ticket.fromColumnId, columnId, 0)
    }
    useUndoStore.getState().pushColumnCreate(
      projectId,
      columnId,
      action.columnName,
      true,
      action.movedTickets?.map((t) => ({ ticketId: t.ticketId, fromColumnId: t.fromColumnId })),
    )
    showUndoRedoToast('success', {
      title: 'Column recreated',
      description: `"${action.columnName}" added back`,
      duration: getEffectiveDuration(5000),
    })
    await refresh(queryClient, projectId)
    return true
  } catch (error) {
    settleFailure(error, {
      title: 'Could not redo the column creation',
      direction: 'redo',
      keep: () => useUndoStore.getState().pushRedo(entry),
    })
    await refresh(queryClient, projectId)
    return false
  }
}

// ─── Edit (name, icon, colour) ───────────────────────────────────────────────

type Look = { name: string; icon: string | null; color: string | null }

/** Show a column with another name, icon and colour, and store them. */
function showLook(projectId: string, columnId: string, look: Look): () => Promise<void> {
  const board = useBoardStore.getState()
  board.setColumns(
    projectId,
    board.getColumns(projectId).map((c) => (c.id === columnId ? { ...c, ...look } : c)),
  )
  return async () => {
    if (isDemoMode()) return
    await undoRequest(columnPath(projectId, columnId), 'PATCH', {
      body: look,
      failure: 'Failed to update column',
    })
  }
}

const lookBefore = (action: ActionOf<'columnRename'>): Look => ({
  name: action.oldName,
  icon: action.oldIcon,
  color: action.oldColor,
})
const lookAfter = (action: ActionOf<'columnRename'>): Look => ({
  name: action.newName,
  icon: action.newIcon,
  color: action.newColor,
})

/** Undo editing a column: its previous name, icon and colour. */
export async function undoColumnRename(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnRename') return false
  const action = entry.action
  const persist = showLook(entry.projectId, action.columnId, lookBefore(action))
  useUndoStore.getState().pushRedo(entry)

  const saved = await carryOut(persist, undoFailure('Could not undo the column update', entry))
  if (saved) {
    showUndoRedoToast('success', {
      title: 'Column update undone',
      description: `Reverted to "${action.oldName}"`,
      duration: 3000,
    })
  }
  await refresh(queryClient, entry.projectId)
  return saved
}

/** Redo editing a column. */
export async function redoColumnRename(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnRename') return false
  const action = entry.action
  const persist = showLook(entry.projectId, action.columnId, lookAfter(action))
  useUndoStore
    .getState()
    .pushColumnRename(
      entry.projectId,
      action.columnId,
      action.oldName,
      action.newName,
      action.oldIcon,
      action.newIcon,
      action.oldColor,
      action.newColor,
      true,
    )
  const registered = lastRegistered()

  const saved = await carryOut(
    persist,
    redoFailure('Could not redo the column update', entry, registered),
  )
  if (saved) {
    showUndoRedoToast('success', {
      title: 'Column updated',
      description: `Renamed to "${action.newName}"`,
      duration: getEffectiveDuration(5000),
    })
  }
  await refresh(queryClient, entry.projectId)
  return saved
}

// ─── Delete ──────────────────────────────────────────────────────────────────

/** The same in demo mode: the column and its tickets are written to the browser's storage. */
async function restoreDemoColumn(
  projectId: string,
  column: ColumnWithTickets,
  ticketIds: string[],
): Promise<string> {
  const others = demoStorage.getColumns(projectId).map((c) => c.id)
  const { id } = demoStorage.createColumn(projectId, column)
  others.splice(column.order, 0, id)
  demoStorage.reorderColumns(projectId, others)
  for (const ticketId of ticketIds) {
    if (!demoStorage.getTicket(projectId, ticketId)) continue
    await getDataProvider().updateTicket(projectId, ticketId, { columnId: id })
  }
  return id
}

/**
 * Undo deleting a column: a new column with its name, icon and place, and the
 * tickets it held moved back into it. The board changes once the server has
 * answered: the column's id is the server's to give.
 */
export async function undoColumnDelete(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnDelete') return false
  const action = entry.action
  const { projectId } = entry
  useUndoStore.getState().pushRedo(entry)

  const saved = await carryOut(
    async () => {
      const { name, icon, color, order } = action.column
      const ticketIds = action.movedTicketIds ?? action.column.tickets.map((t) => t.id)
      const board = useBoardStore.getState()
      let columnId: string
      if (isDemoMode()) {
        columnId = await restoreDemoColumn(projectId, action.column, ticketIds)
        board.setColumns(projectId, demoStorage.getColumnsWithTickets(projectId))
      } else {
        const column = await createColumnOnce(entry, name)
        columnId = column.id
        if (icon || color || column.order !== order) {
          await undoRequest(columnPath(projectId, columnId), 'PATCH', {
            body: { ...(icon && { icon }), ...(color && { color }), order },
            failure: 'Failed to restore the column',
          })
        }
        await moveTicketsTo(projectId, ticketIds, () => columnId)
        createdFor.delete(entry)

        // The tickets as they are now: edited, moved on or deleted since
        const held = new Set(ticketIds)
        const now = board.getColumns(projectId)
        const columns = now.map((c) => ({
          ...c,
          tickets: c.tickets.filter((t) => !held.has(t.id)),
        }))
        columns.splice(order, 0, {
          ...action.column,
          id: columnId,
          tickets: now
            .flatMap((c) => c.tickets)
            .filter((t) => held.has(t.id))
            .map((t) => ({ ...t, columnId })),
        })
        board.setColumns(projectId, columns)
      }
      // Redo deletes the column under the id it has now
      action.column.id = columnId
    },
    undoFailure('Could not restore the column', entry),
  )

  if (saved) {
    showUndoRedoToast('success', {
      title: 'Column restored',
      description: `"${action.column.name}" restored`,
      duration: 3000,
    })
  }
  await refresh(queryClient, projectId)
  return saved
}

/** Redo deleting a column: it goes again, its tickets to the column they went to before. */
export async function redoColumnDelete(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'columnDelete') return false
  const action = entry.action
  const { projectId } = entry
  const board = useBoardStore.getState()
  const columns = board.getColumns(projectId)
  const held = columns.find((c) => c.id === action.column.id)?.tickets ?? []
  board.setColumns(
    projectId,
    columns
      .filter((c) => c.id !== action.column.id)
      .map((c) =>
        c.id === action.movedToColumnId && held.length > 0
          ? {
              ...c,
              tickets: [
                ...c.tickets,
                ...held.map((t) => ({ ...t, columnId: action.movedToColumnId })),
              ],
            }
          : c,
      ),
  )
  // With the tickets it holds now: some may have come or gone since the undo
  useUndoStore
    .getState()
    .pushColumnDelete(projectId, { ...action.column, tickets: held }, action.movedToColumnId, true)
  const registered = lastRegistered()

  const saved = await carryOut(
    async () => {
      if (isDemoMode()) {
        demoStorage.deleteColumn(projectId, action.column.id, action.movedToColumnId)
        board.setColumns(projectId, demoStorage.getColumnsWithTickets(projectId))
        return
      }
      // Always with a target: the column may hold tickets this tab does not know
      const query = new URLSearchParams({ moveTicketsTo: action.movedToColumnId })
      const response = await undoRequest(
        `${columnPath(projectId, action.column.id)}?${query}`,
        'DELETE',
        { failure: 'Failed to delete column', goneIsFine: true },
      )
      const answer = (await response?.json()) as { movedTicketIds?: string[] } | undefined
      if (registered?.action.type === 'columnDelete') {
        registered.action.movedTicketIds = answer?.movedTicketIds
      }
    },
    redoFailure('Could not redo the column deletion', entry, registered),
  )

  if (saved) {
    showUndoRedoToast('error', {
      title: 'Column deleted',
      description: `"${action.column.name}" deleted`,
      duration: getEffectiveDuration(5000),
    })
  }
  await refresh(queryClient, projectId)
  return saved
}
