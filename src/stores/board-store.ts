import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { logger } from '@/lib/logger'
import {
  applyPlacements,
  compareTicketRank,
  type RankedTicket,
  type TicketPlacement,
  TicketPlacementError,
} from '@/lib/ticket-order'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

// Column sort options
export const COLUMN_SORT_OPTIONS = [
  'manual',
  'priority-desc',
  'priority-asc',
  'due-date-asc',
  'due-date-desc',
  'story-points-desc',
  'story-points-asc',
  'created-asc',
  'created-desc',
] as const

export type ColumnSortOption = (typeof COLUMN_SORT_OPTIONS)[number]

// Human-readable labels for sort options
export const COLUMN_SORT_LABELS: Record<ColumnSortOption, string> = {
  manual: 'Manual',
  'priority-desc': 'Priority (high to low)',
  'priority-asc': 'Priority (low to high)',
  'due-date-asc': 'Due date (earliest first)',
  'due-date-desc': 'Due date (latest first)',
  'story-points-desc': 'Story points (high to low)',
  'story-points-asc': 'Story points (low to high)',
  'created-asc': 'Created (oldest first)',
  'created-desc': 'Created (newest first)',
}

// Priority order for sorting (higher index = higher priority)
const PRIORITY_ORDER: Record<string, number> = {
  lowest: 0,
  low: 1,
  medium: 2,
  high: 3,
  highest: 4,
  critical: 5,
}

// Sort tickets by the specified option
export function sortTickets(
  tickets: TicketWithRelations[],
  sortOption: ColumnSortOption,
): TicketWithRelations[] {
  if (sortOption === 'manual') {
    // Manual sorting - by rank, with the tie-break the server repairs ties by
    return [...tickets].sort(compareTicketRank)
  }

  const sorted = [...tickets]

  switch (sortOption) {
    case 'priority-desc':
      sorted.sort((a, b) => (PRIORITY_ORDER[b.priority] ?? 0) - (PRIORITY_ORDER[a.priority] ?? 0))
      break
    case 'priority-asc':
      sorted.sort((a, b) => (PRIORITY_ORDER[a.priority] ?? 0) - (PRIORITY_ORDER[b.priority] ?? 0))
      break
    case 'due-date-asc':
      sorted.sort((a, b) => {
        // Tickets without due date go to the end
        if (!a.dueDate && !b.dueDate) return 0
        if (!a.dueDate) return 1
        if (!b.dueDate) return -1
        return new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime()
      })
      break
    case 'due-date-desc':
      sorted.sort((a, b) => {
        // Tickets without due date go to the end
        if (!a.dueDate && !b.dueDate) return 0
        if (!a.dueDate) return 1
        if (!b.dueDate) return -1
        return new Date(b.dueDate).getTime() - new Date(a.dueDate).getTime()
      })
      break
    case 'story-points-desc':
      sorted.sort((a, b) => {
        // Tickets without story points go to the end
        if (a.storyPoints === null && b.storyPoints === null) return 0
        if (a.storyPoints === null) return 1
        if (b.storyPoints === null) return -1
        return b.storyPoints - a.storyPoints
      })
      break
    case 'story-points-asc':
      sorted.sort((a, b) => {
        // Tickets without story points go to the end
        if (a.storyPoints === null && b.storyPoints === null) return 0
        if (a.storyPoints === null) return 1
        if (b.storyPoints === null) return -1
        return a.storyPoints - b.storyPoints
      })
      break
    case 'created-asc':
      sorted.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      break
    case 'created-desc':
      sorted.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      break
  }

  return sorted
}

/**
 * Apply the ticket position rule (`src/lib/ticket-order.ts`) to a board: the
 * same computation the server runs in `placeTickets()`, so an optimistic move
 * gives every ticket the rank the server will store.
 *
 * Returns new columns with each ticket in the column and at the rank the
 * placements give it; tickets that did not change keep their identity. A
 * placement that cannot be applied (unknown column, ticket or neighbour)
 * leaves the board as it is.
 */
export function placeTicketsInColumns(
  columns: ColumnWithTickets[],
  placements: readonly TicketPlacement[],
): ColumnWithTickets[] {
  const columnIds = new Set(columns.map((column) => column.id))
  if (placements.some((p) => p.columnId !== undefined && !columnIds.has(p.columnId))) {
    return columns
  }

  const byId = new Map<string, TicketWithRelations>()
  const ranked: RankedTicket[] = []
  for (const column of columns) {
    for (const ticket of column.tickets) {
      byId.set(ticket.id, ticket)
      ranked.push({
        id: ticket.id,
        // The column a ticket is shown in is the one that holds it
        columnId: column.id,
        order: ticket.order,
        updatedAt: ticket.updatedAt,
        number: ticket.number,
      })
    }
  }

  let placed: ReturnType<typeof applyPlacements>
  try {
    placed = applyPlacements(ranked, placements)
  } catch (error) {
    if (error instanceof TicketPlacementError) {
      logger.warn('Ticket placement not applied', { message: error.message })
      return columns
    }
    throw error
  }

  const ticketsByColumn = new Map<string, TicketWithRelations[]>(
    columns.map((column) => [column.id, []]),
  )
  for (const position of placed) {
    const ticket = byId.get(position.id)
    if (!ticket) continue
    const unchanged = ticket.order === position.order && ticket.columnId === position.columnId
    ticketsByColumn
      .get(position.columnId)
      ?.push(unchanged ? ticket : { ...ticket, order: position.order, columnId: position.columnId })
  }

  return columns.map((column) => ({ ...column, tickets: ticketsByColumn.get(column.id) ?? [] }))
}

/**
 * Where a ticket update puts the ticket, if anywhere: the server's rule for
 * PATCH /tickets/[ticketId]. A column change without a position is the bottom
 * of the new column; an `order` is the rank in the project.
 */
function placementForUpdate(
  columns: ColumnWithTickets[],
  ticketId: string,
  updates: Partial<TicketWithRelations>,
): TicketPlacement | null {
  const currentColumn = columns.find((column) => column.tickets.some((t) => t.id === ticketId))
  const ticket = currentColumn?.tickets.find((t) => t.id === ticketId)
  if (!currentColumn || !ticket) return null

  const columnChanges = updates.columnId !== undefined && updates.columnId !== currentColumn.id
  const column = columnChanges ? { columnId: updates.columnId } : {}
  if (updates.order !== undefined && (columnChanges || updates.order !== ticket.order)) {
    return { ticketIds: [ticketId], ...column, rank: updates.order }
  }
  return columnChanges ? { ticketIds: [ticketId], ...column } : null
}

/**
 * Apply one ticket's field updates to a board. A change of column (a status
 * change) or of `order` moves the ticket by the position rule, as the server
 * does for the same PATCH; a resolution change is carried into the tickets
 * that link to it. Null when the update names a column the board does not have.
 */
function applyTicketUpdate(
  projectId: string,
  columns: ColumnWithTickets[],
  ticketId: string,
  updates: Partial<TicketWithRelations>,
): ColumnWithTickets[] | null {
  const currentColumn = columns.find((col) => col.tickets.some((t) => t.id === ticketId))
  if (
    currentColumn &&
    updates.columnId &&
    updates.columnId !== currentColumn.id &&
    !columns.some((col) => col.id === updates.columnId)
  ) {
    logger.warn('Target column not found for ticket move', {
      projectId,
      ticketId,
      targetColumnId: updates.columnId,
    })
    return null
  }

  const placement = placementForUpdate(columns, ticketId, updates)
  const placed = placement ? placeTicketsInColumns(columns, [placement]) : columns

  // Position and column come from the placement; the rest are plain fields
  const { order: _order, columnId: _columnId, ...fields } = updates
  const resolutionChanged = 'resolution' in updates
  if (Object.keys(fields).length === 0) return placed

  return placed.map((column) => ({
    ...column,
    tickets: column.tickets.map((ticket) => {
      if (ticket.id === ticketId) return { ...ticket, ...fields }
      if (resolutionChanged) {
        return propagateResolution(ticket, ticketId, updates.resolution ?? null)
      }
      return ticket
    }),
  }))
}

/** The ids of `ticketIds` in the order the board shows them: by column, then top to bottom. */
function inDisplayOrder(columns: ColumnWithTickets[], ticketIds: readonly string[]): string[] {
  const wanted = new Set(ticketIds)
  return [...columns]
    .sort((a, b) => a.order - b.order)
    .flatMap((column) => column.tickets.filter((t) => wanted.has(t.id)).map((t) => t.id))
}

// When a child ticket's resolution changes, update the parent ticket's subtasks array
function propagateResolutionToSubtasks(
  ticket: TicketWithRelations,
  changedTicketId: string,
  newResolution: string | null,
): TicketWithRelations {
  if (!ticket.subtasks?.some((s) => s.id === changedTicketId)) {
    return ticket
  }
  return {
    ...ticket,
    subtasks: ticket.subtasks.map((s) =>
      s.id === changedTicketId ? { ...s, resolution: newResolution } : s,
    ),
  }
}

// When a ticket's resolution changes, update linkedTicket.resolution in other tickets' link data
function propagateResolutionToLinks(
  ticket: TicketWithRelations,
  changedTicketId: string,
  newResolution: string | null,
): TicketWithRelations {
  if (!ticket.links?.some((l) => l.linkedTicket.id === changedTicketId)) {
    return ticket
  }
  return {
    ...ticket,
    links: ticket.links.map((link) =>
      link.linkedTicket.id === changedTicketId
        ? { ...link, linkedTicket: { ...link.linkedTicket, resolution: newResolution } }
        : link,
    ),
  }
}

// Propagate a resolution change to both links and parent subtask arrays
function propagateResolution(
  ticket: TicketWithRelations,
  changedTicketId: string,
  newResolution: string | null,
): TicketWithRelations {
  let result = propagateResolutionToLinks(ticket, changedTicketId, newResolution)
  result = propagateResolutionToSubtasks(result, changedTicketId, newResolution)
  return result
}

// Helper to create default columns for a project
// Note: "Backlog" is not a column - tickets without a sprint are in the backlog view
function createDefaultColumns(projectId: string): ColumnWithTickets[] {
  return [
    { id: `${projectId}-col-1`, name: 'To Do', order: 0, projectId, tickets: [] },
    { id: `${projectId}-col-2`, name: 'In Progress', order: 1, projectId, tickets: [] },
    { id: `${projectId}-col-3`, name: 'Review', order: 2, projectId, tickets: [] },
    { id: `${projectId}-col-4`, name: 'Done', order: 3, projectId, tickets: [] },
  ]
}

// Helper to revive Date objects from JSON
function reviveDates(obj: unknown): unknown {
  if (obj === null || obj === undefined) return obj
  if (typeof obj === 'string') {
    // Check if it looks like an ISO date string
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(obj)) {
      return new Date(obj)
    }
    return obj
  }
  if (Array.isArray(obj)) {
    return obj.map(reviveDates)
  }
  if (typeof obj === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      result[key] = reviveDates(value)
    }
    return result
  }
  return obj
}

// Helper to validate columns structure from localStorage
function isValidColumns(columns: unknown): columns is ColumnWithTickets[] {
  if (!Array.isArray(columns)) return false
  return columns.every(
    (col) =>
      col &&
      typeof col === 'object' &&
      'id' in col &&
      'tickets' in col &&
      Array.isArray(col.tickets),
  )
}

interface BoardState {
  // Store columns per project: Record<projectId, ColumnWithTickets[]>
  projects: Record<string, ColumnWithTickets[]>

  // Get columns for a specific project (with default fallback)
  getColumns: (projectId: string) => ColumnWithTickets[]
  setColumns: (projectId: string, columns: ColumnWithTickets[]) => void

  // Sync tickets from API response (organizes by column)
  syncTicketsFromAPI: (projectId: string, tickets: TicketWithRelations[]) => void

  // Hydration state
  _hasHydrated: boolean
  setHasHydrated: (value: boolean) => void

  // Collapsed columns: Record<columnId, boolean>
  collapsedColumns: Record<string, boolean>
  isColumnCollapsed: (columnId: string) => boolean
  toggleColumnCollapsed: (columnId: string) => void
  setColumnCollapsed: (columnId: string, collapsed: boolean) => void

  // Search/filter (per project)
  searchQueries: Record<string, string>
  getSearchQuery: (projectId: string) => string
  setSearchQuery: (projectId: string, query: string) => void

  // Column sorting: Record<columnId, ColumnSortOption>
  columnSorts: Record<string, ColumnSortOption>
  getColumnSort: (columnId: string) => ColumnSortOption
  setColumnSort: (columnId: string, sort: ColumnSortOption) => void
  clearAllColumnSorts: () => void

  // Get the next ticket number (max + 1) for a project
  getNextTicketNumber: (projectId: string) => number

  // The rank a new ticket gets: one past the highest in the project
  getNextTicketOrder: (projectId: string) => number

  // Place tickets by the shared position rule (src/lib/ticket-order.ts):
  // every move and reorder below is one of these
  placeTickets: (projectId: string, placements: TicketPlacement | TicketPlacement[]) => void

  // Optimistic updates for drag and drop
  moveTicket: (
    projectId: string,
    ticketId: string,
    fromColumnId: string,
    toColumnId: string,
    newOrder: number,
  ) => void

  // Move multiple tickets to a column (from any source columns)
  moveTickets: (
    projectId: string,
    ticketIds: string[],
    toColumnId: string,
    newOrder: number,
  ) => void

  // Reorder ticket within the same column
  reorderTicket: (projectId: string, columnId: string, ticketId: string, newIndex: number) => void

  // Reorder multiple tickets within the same column (for multi-select drag)
  reorderTickets: (
    projectId: string,
    columnId: string,
    ticketIds: string[],
    targetIndex: number,
  ) => void

  // Update a single ticket
  updateTicket: (projectId: string, ticketId: string, updates: Partial<TicketWithRelations>) => void

  // Update multiple tickets in a single state change (for batch operations)
  updateTickets: (
    projectId: string,
    updates: Array<{ ticketId: string; updates: Partial<TicketWithRelations> }>,
  ) => void

  // Add a new ticket
  addTicket: (projectId: string, columnId: string, ticket: TicketWithRelations) => void

  // Remove a ticket
  removeTicket: (projectId: string, ticketId: string) => void

  // Forget everything cached for these projects (the user lost access to them,
  // they were deleted, or the user signed out)
  removeProjects: (projectIds: string[]) => void
}

export const useBoardStore = create<BoardState>()(
  persist(
    (set, get) => ({
      projects: {},

      getColumns: (projectId: string) => {
        const state = get()
        const columns = state.projects[projectId]
        // Validate columns structure to prevent crashes from corrupted localStorage
        if (!columns || !isValidColumns(columns)) {
          return createDefaultColumns(projectId)
        }
        return columns
      },

      setColumns: (projectId: string, columns: ColumnWithTickets[]) =>
        set((state) => ({
          projects: { ...state.projects, [projectId]: columns },
        })),

      syncTicketsFromAPI: (projectId: string, tickets: TicketWithRelations[]) =>
        set((state) => {
          logger.debug('Syncing tickets from API', { projectId, ticketCount: tickets.length })

          // Get existing columns or create defaults
          const existingColumns = state.projects[projectId]
          const columns =
            existingColumns && isValidColumns(existingColumns)
              ? existingColumns
              : createDefaultColumns(projectId)

          // Group tickets by columnId
          const ticketsByColumn = new Map<string, TicketWithRelations[]>()
          for (const ticket of tickets) {
            const columnTickets = ticketsByColumn.get(ticket.columnId) || []
            columnTickets.push(ticket)
            ticketsByColumn.set(ticket.columnId, columnTickets)
          }

          // Update columns with their tickets, preserving column order
          const newColumns = columns.map((column) => {
            const columnTickets = ticketsByColumn.get(column.id) || []
            // Sort tickets by rank (ties as the server would repair them)
            columnTickets.sort(compareTicketRank)
            return {
              ...column,
              tickets: columnTickets,
            }
          })

          return {
            projects: { ...state.projects, [projectId]: newColumns },
          }
        }),

      // Hydration state
      _hasHydrated: false,
      setHasHydrated: (value) => set({ _hasHydrated: value }),

      // Collapsed columns
      collapsedColumns: {},
      isColumnCollapsed: (columnId: string) => {
        return get().collapsedColumns[columnId] ?? false
      },
      toggleColumnCollapsed: (columnId: string) =>
        set((state) => ({
          collapsedColumns: {
            ...state.collapsedColumns,
            [columnId]: !state.collapsedColumns[columnId],
          },
        })),
      setColumnCollapsed: (columnId: string, collapsed: boolean) =>
        set((state) => ({
          collapsedColumns: {
            ...state.collapsedColumns,
            [columnId]: collapsed,
          },
        })),

      // Search/filter (per project)
      searchQueries: {},
      getSearchQuery: (projectId: string) => {
        return get().searchQueries[projectId] || ''
      },
      setSearchQuery: (projectId: string, query: string) =>
        set((state) => ({
          searchQueries: { ...state.searchQueries, [projectId]: query },
        })),

      // Column sorting
      columnSorts: {},
      getColumnSort: (columnId: string) => {
        return get().columnSorts[columnId] ?? 'manual'
      },
      setColumnSort: (columnId: string, sort: ColumnSortOption) =>
        set((state) => ({
          columnSorts: { ...state.columnSorts, [columnId]: sort },
        })),
      clearAllColumnSorts: () => set({ columnSorts: {} }),

      // Get the next ticket number for a project
      getNextTicketNumber: (projectId: string) => {
        const columns = get().getColumns(projectId)
        const allTickets = columns.flatMap((col) => col.tickets)
        if (allTickets.length === 0) return 1
        return Math.max(...allTickets.map((t) => t.number)) + 1
      },

      getNextTicketOrder: (projectId: string) => {
        const orders = get()
          .getColumns(projectId)
          .flatMap((col) => col.tickets.map((t) => t.order))
        return orders.length === 0 ? 0 : Math.max(...orders) + 1
      },

      placeTickets: (projectId, placements) =>
        set((state) => {
          const list = Array.isArray(placements) ? placements : [placements]
          logger.debug('Placing tickets', { projectId, placements: list })
          const columns = state.getColumns(projectId)
          const newColumns = placeTicketsInColumns(columns, list)
          if (newColumns === columns) return state
          return { projects: { ...state.projects, [projectId]: newColumns } }
        }),

      // `newOrder` is the index among the tickets already in the target column
      moveTicket: (projectId, ticketId, fromColumnId, toColumnId, newOrder) => {
        logger.debug('Moving ticket', { projectId, ticketId, fromColumnId, toColumnId, newOrder })
        const source = get()
          .getColumns(projectId)
          .find((c) => c.id === fromColumnId)
        if (!source?.tickets.some((t) => t.id === ticketId)) return
        get().placeTickets(projectId, {
          ticketIds: [ticketId],
          columnId: toColumnId,
          index: newOrder,
        })
      },

      // The tickets keep the order the board shows them in (leftmost column
      // first, then top to bottom); `newOrder` is the index among the other
      // tickets of the target column
      moveTickets: (projectId, ticketIds, toColumnId, newOrder) => {
        logger.debug('Moving multiple tickets', {
          projectId,
          ticketIds,
          toColumnId,
          newOrder,
          count: ticketIds.length,
        })
        const startTime = performance.now()
        const ordered = inDisplayOrder(get().getColumns(projectId), ticketIds)
        if (ordered.length === 0) return
        get().placeTickets(projectId, {
          ticketIds: ordered,
          columnId: toColumnId,
          index: newOrder,
        })
        const duration = performance.now() - startTime
        logger.performance('moveTickets', duration, { count: ticketIds.length, toColumnId })
      },

      // `newIndex` is the index the ticket ends up at in its column
      reorderTicket: (projectId, columnId, ticketId, newIndex) => {
        logger.debug('Reordering ticket', { projectId, columnId, ticketId, newIndex })
        const column = get()
          .getColumns(projectId)
          .find((c) => c.id === columnId)
        const currentIndex = column?.tickets.findIndex((t) => t.id === ticketId) ?? -1
        if (currentIndex === -1 || currentIndex === newIndex) return
        get().placeTickets(projectId, { ticketIds: [ticketId], columnId, index: newIndex })
      },

      // The tickets keep their relative order and land above the ticket that
      // is at `targetIndex` now (at the bottom when there is none, or when it
      // is one of the tickets being moved)
      reorderTickets: (projectId, columnId, ticketIds, targetIndex) => {
        logger.debug('Reordering multiple tickets', {
          projectId,
          columnId,
          ticketIds,
          targetIndex,
          count: ticketIds.length,
        })
        const column = get()
          .getColumns(projectId)
          .find((c) => c.id === columnId)
        if (!column) return
        const moving = column.tickets.filter((t) => ticketIds.includes(t.id)).map((t) => t.id)
        if (moving.length === 0) return
        const target = column.tickets[targetIndex]
        const beforeTicketId = target && !moving.includes(target.id) ? target.id : undefined
        get().placeTickets(
          projectId,
          beforeTicketId !== undefined
            ? { ticketIds: moving, columnId, beforeTicketId }
            : { ticketIds: moving, columnId, index: column.tickets.length },
        )
      },

      updateTicket: (projectId, ticketId, updates) =>
        set((state) => {
          logger.debug('Updating ticket', { projectId, ticketId, updates })

          const columns = state.getColumns(projectId)
          const newColumns = applyTicketUpdate(projectId, columns, ticketId, updates)
          if (newColumns === null) return state

          return {
            projects: { ...state.projects, [projectId]: newColumns },
          }
        }),

      updateTickets: (projectId, updates) =>
        set((state) => {
          logger.debug('Batch updating tickets', { projectId, count: updates.length })

          let columns = state.getColumns(projectId)

          // Apply all updates in a single pass
          for (const { ticketId, updates: ticketUpdates } of updates) {
            columns = applyTicketUpdate(projectId, columns, ticketId, ticketUpdates) ?? columns
          }

          return {
            projects: { ...state.projects, [projectId]: columns },
          }
        }),

      addTicket: (projectId, columnId, ticket) =>
        set((state) => {
          logger.info('Adding ticket', {
            projectId,
            ticketId: ticket.id,
            columnId,
            title: ticket.title,
          })
          const columns = state.getColumns(projectId)
          const newColumns = columns.map((column) =>
            column.id === columnId ? { ...column, tickets: [...column.tickets, ticket] } : column,
          )
          return {
            projects: { ...state.projects, [projectId]: newColumns },
          }
        }),

      removeTicket: (projectId, ticketId) =>
        set((state) => {
          logger.info('Removing ticket', { projectId, ticketId })
          const columns = state.getColumns(projectId)
          const newColumns = columns.map((column) => ({
            ...column,
            tickets: column.tickets.filter((t) => t.id !== ticketId),
          }))
          return {
            projects: { ...state.projects, [projectId]: newColumns },
          }
        }),

      removeProjects: (projectIds) =>
        set((state) => {
          const gone = new Set(projectIds)
          const cached = [...Object.keys(state.projects), ...Object.keys(state.searchQueries)]
          if (!cached.some((projectId) => gone.has(projectId))) return state
          logger.info('Removing cached projects', { projectIds })

          // Per-column settings are keyed by column id: collect the columns of
          // the projects being removed while their data is still here
          const goneColumnIds = new Set<string>()
          for (const [projectId, columns] of Object.entries(state.projects)) {
            if (!gone.has(projectId) || !isValidColumns(columns)) continue
            for (const column of columns) goneColumnIds.add(column.id)
          }
          const withoutKeys = <T>(record: Record<string, T>, keys: Set<string>) =>
            Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)))

          return {
            projects: withoutKeys(state.projects, gone),
            searchQueries: withoutKeys(state.searchQueries, gone),
            collapsedColumns: withoutKeys(state.collapsedColumns, goneColumnIds),
            columnSorts: withoutKeys(state.columnSorts, goneColumnIds),
          }
        }),
    }),
    {
      name: 'punt-board-storage',
      // Don't persist searchQueries or hydration state
      partialize: (state) => ({
        projects: state.projects,
        collapsedColumns: state.collapsedColumns,
        columnSorts: state.columnSorts,
      }),
      // Revive Date objects when loading from storage and mark as hydrated
      onRehydrateStorage: () => (state) => {
        if (state) {
          logger.debug('Rehydrating board store from localStorage')
          // Revive dates in all projects, skipping invalid entries
          const revivedProjects: Record<string, ColumnWithTickets[]> = {}
          for (const [projectId, columns] of Object.entries(state.projects)) {
            // Validate columns structure before processing
            if (!isValidColumns(columns)) {
              logger.warn('Invalid columns structure in localStorage, skipping', { projectId })
              continue
            }
            revivedProjects[projectId] = reviveDates(columns) as ColumnWithTickets[]
          }
          state.projects = revivedProjects
          state.setHasHydrated(true)
          logger.info('Board store rehydrated', {
            projectCount: Object.keys(state.projects).length,
          })
        }
      },
    },
  ),
)
