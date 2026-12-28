'use client'

import {
  type CollisionDetection,
  closestCorners,
  DndContext,
  type DragEndEvent,
  type DragOverEvent,
  DragOverlay,
  type DragStartEvent,
  PointerSensor,
  rectIntersection,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { arrayMove, horizontalListSortingStrategy, SortableContext } from '@dnd-kit/sortable'
import { useQueryClient } from '@tanstack/react-query'
import { Layers } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { EmptyState } from '@/components/common/empty-state'
import { columnKeys } from '@/hooks/queries/use-tickets'
import { useHasPermission } from '@/hooks/use-permissions'
import { getTabId } from '@/hooks/use-realtime'
import {
  moveTickets as moveTicketsAction,
  reorderTickets as reorderTicketsAction,
} from '@/lib/actions'
import { apiFetch } from '@/lib/base-path'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { PERMISSIONS } from '@/lib/permissions'
import { columnIndexOfDrop } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { AddColumnButton } from './add-column-button'
import { KanbanCard } from './kanban-card'
import { KanbanColumn } from './kanban-column'
import { SortableColumn } from './sortable-column'

interface KanbanBoardProps {
  projectKey: string
  projectId: string
  filteredColumns: ColumnWithTickets[]
  activeSprintId?: string | null
}

export function KanbanBoard({
  projectKey,
  projectId,
  filteredColumns,
  activeSprintId = null,
}: KanbanBoardProps) {
  const queryClient = useQueryClient()
  const { getColumns, setColumns, getColumnSort, _hasHydrated } = useBoardStore()
  const { setCreateTicketOpen } = useUIStore()
  const canManageBoard = useHasPermission(projectId, PERMISSIONS.BOARD_MANAGE)

  // Get unfiltered columns for drag/drop operations (need full data for snapshots)
  const columns = getColumns(projectId)

  // Drag state - only for visual feedback, no store updates during drag
  const [activeTicket, setActiveTicket] = useState<TicketWithRelations | null>(null)
  const [activeColumn, setActiveColumn] = useState<ColumnWithTickets | null>(null)
  const [draggingTicketIds, setDraggingTicketIds] = useState<string[]>([])
  const [insertPosition, setInsertPosition] = useState<{
    columnId: string
    index: number // visual index (for indicator rendering)
    rawIndex: number // raw index in store's ticket array (for action)
  } | null>(null)
  const [addColumnPendingTicketIds, setAddColumnPendingTicketIds] = useState<string[]>([])

  // Refs for drag operation (no re-renders)
  const beforeDragSnapshot = useRef<ColumnWithTickets[] | null>(null)
  const draggedIdsRef = useRef<string[]>([])
  const insertPositionRef = useRef<{
    columnId: string
    index: number
    rawIndex: number
  } | null>(null)

  // Continuously calculate insert position on every pointer move.
  // dnd-kit's onDragOver only fires when the `over` target changes,
  // so moving within the same column wouldn't update the index.
  // This listener fires on every move and determines both column and
  // index from the DOM, completely independent of dnd-kit's over state.
  useEffect(() => {
    const handler = (e: PointerEvent) => {
      const snapshot = beforeDragSnapshot.current
      const draggedIds = draggedIdsRef.current
      if (!snapshot || draggedIds.length === 0) return

      const pointerX = e.clientX
      const pointerY = e.clientY

      // Find which column the pointer is in
      const columnEls = document.querySelectorAll<HTMLElement>('[data-column-id]')
      let targetColumnId: string | null = null
      for (const el of columnEls) {
        const rect = el.getBoundingClientRect()
        if (pointerX >= rect.left && pointerX <= rect.right) {
          targetColumnId = el.getAttribute('data-column-id')
          break
        }
      }

      if (!targetColumnId) return

      const targetColumn = snapshot.find((col) => col.id === targetColumnId)
      if (!targetColumn) return

      const visibleTickets = targetColumn.tickets.filter((t) => !draggedIds.includes(t.id))

      // Find insert position from pointer Y against card midpoints
      let visualIndex = visibleTickets.length
      let insertBeforeTicketId: string | null = null

      const columnEl = document.querySelector(`[data-column-id="${targetColumnId}"]`)
      if (columnEl) {
        const cardEls = columnEl.querySelectorAll('[data-ticket-card]')
        for (let i = 0; i < cardEls.length; i++) {
          const rect = cardEls[i].getBoundingClientRect()
          if (pointerY < rect.top + rect.height / 2) {
            visualIndex = i
            const wrapper = cardEls[i].closest('[data-ticket-id]')
            insertBeforeTicketId = wrapper?.getAttribute('data-ticket-id') ?? null
            break
          }
        }
      }

      // Map visual index to raw index in store's ticket array
      let rawIndex = visibleTickets.length
      if (insertBeforeTicketId) {
        rawIndex = visibleTickets.findIndex((t) => t.id === insertBeforeTicketId)
        if (rawIndex === -1) rawIndex = visibleTickets.length
      }

      const pos = { columnId: targetColumnId, index: visualIndex, rawIndex }
      insertPositionRef.current = pos
      setInsertPosition(pos)
    }
    document.addEventListener('pointermove', handler, { capture: true })
    return () => document.removeEventListener('pointermove', handler, { capture: true })
  }, [])

  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    }),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: 200,
        tolerance: 5,
      },
    }),
  )

  // Custom collision detection:
  // - Column drags: only snap to other columns
  // - Ticket drags: closestCorners for columns/tickets first, fall back to
  //   rectIntersection for Add Column zone (so it only activates when the
  //   ticket is past all real columns)
  const collisionDetection: CollisionDetection = useCallback((args) => {
    const isColumnDrag = args.active.data.current?.type === 'sortable-column'
    if (isColumnDrag) {
      const columnContainers = args.droppableContainers.filter(
        (container) => container.data.current?.type === 'sortable-column',
      )
      return closestCorners({ ...args, droppableContainers: columnContainers })
    }

    // Check if ticket overlaps the Add Column zone
    const addColumnContainers = args.droppableContainers.filter(
      (container) => container.data.current?.type === 'add-column',
    )
    const addColumnCollisions = rectIntersection({
      ...args,
      droppableContainers: addColumnContainers,
    })

    // Check columns/tickets (excludes add-column)
    const nonAddColumnContainers = args.droppableContainers.filter(
      (container) => container.data.current?.type !== 'add-column',
    )
    const columnCollisions = closestCorners({
      ...args,
      droppableContainers: nonAddColumnContainers,
    })

    // If overlapping add-column, check if the pointer is actually past the last column
    // by comparing pointer position to the add-column rect
    if (addColumnCollisions.length > 0 && args.pointerCoordinates) {
      const addColumnContainer = addColumnContainers[0]
      const addColumnRect = addColumnContainer?.rect.current
      if (addColumnRect && args.pointerCoordinates.x >= addColumnRect.left) {
        return addColumnCollisions
      }
    }

    return columnCollisions
  }, [])

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const { active } = event
      const type = active.data.current?.type

      // Column drag
      if (type === 'sortable-column') {
        const col = active.data.current?.column as ColumnWithTickets
        setActiveColumn(col)
        return
      }

      // Ticket drag
      if (type !== 'ticket') return

      const ticket = active.data.current?.ticket as TicketWithRelations
      setActiveTicket(ticket)

      // Determine which tickets are being dragged
      const selectionStore = useSelectionStore.getState()
      const selectedIds = Array.from(selectionStore.selectedTicketIds)
      const activeId = active.id as string

      let ticketIds: string[]
      if (selectedIds.length > 1 && selectedIds.includes(activeId)) {
        ticketIds = selectedIds
      } else {
        if (selectedIds.length > 0) {
          selectionStore.clearSelection()
        }
        ticketIds = [activeId]
      }

      setDraggingTicketIds(ticketIds)
      draggedIdsRef.current = ticketIds

      // Save snapshot for undo
      beforeDragSnapshot.current = columns.map((col) => ({
        ...col,
        tickets: col.tickets.map((t) => ({ ...t })),
      }))
    },
    [columns],
  )

  // handleDragOver only handles special zones (add-column).
  // Insert position calculation is done in the pointermove listener above,
  // which fires on every pointer move (unlike onDragOver which only fires
  // when dnd-kit's `over` target changes).
  const handleDragOver = useCallback((event: DragOverEvent) => {
    const { active, over } = event
    if (active.data.current?.type === 'sortable-column') return

    // Clear indicator when pointer leaves all columns
    if (!over) {
      insertPositionRef.current = null
      setInsertPosition(null)
    }
  }, [])

  const handleDragEnd = useCallback(
    async (event: DragEndEvent) => {
      const { active, over } = event

      // Handle column drag end
      if (active.data.current?.type === 'sortable-column') {
        setActiveColumn(null)

        if (!over || active.id === over.id) return

        const oldIndex = columns.findIndex((col) => col.id === active.id)
        const newIndex = columns.findIndex((col) => col.id === over.id)

        if (oldIndex === -1 || newIndex === -1 || oldIndex === newIndex) return

        // Optimistically reorder columns in the store
        const reorderedColumns = arrayMove(columns, oldIndex, newIndex).map((col, i) => ({
          ...col,
          order: i,
        }))
        setColumns(projectId, reorderedColumns)

        // Persist to server
        if (isDemoMode()) {
          demoStorage.reorderColumns(
            projectId,
            reorderedColumns.map((c) => c.id),
          )
        } else {
          try {
            const tabId = getTabId()
            const headers: HeadersInit = {
              'Content-Type': 'application/json',
              ...(tabId && { 'X-Tab-Id': tabId }),
            }

            const res = await apiFetch(`/api/projects/${projectKey}/columns/reorder`, {
              method: 'POST',
              headers,
              body: JSON.stringify({ columnIds: reorderedColumns.map((c) => c.id) }),
            })

            if (!res.ok) {
              const error = await res.json().catch(() => ({ error: 'Failed to reorder columns' }))
              throw new Error(error.error ?? 'Failed to reorder columns')
            }

            queryClient.invalidateQueries({ queryKey: columnKeys.byProject(projectId) })
          } catch (error) {
            // Rollback on failure
            setColumns(projectId, columns)
            showToast.error('Failed to reorder columns', {
              description: error instanceof Error ? error.message : 'An error occurred',
            })
          }
        }
        return
      }

      // Handle ticket dropped on "Add Column" zone
      if (over?.data.current?.type === 'add-column') {
        const draggedIds = draggedIdsRef.current
        if (draggedIds.length > 0) {
          setAddColumnPendingTicketIds([...draggedIds])
          // Keep draggingTicketIds so tickets stay visually hidden while dialog is open
        }
        // Cleanup drag state (but NOT draggingTicketIds)
        setActiveTicket(null)
        setInsertPosition(null)
        beforeDragSnapshot.current = null
        draggedIdsRef.current = []
        return
      }

      // Handle ticket drag end — read from ref to avoid stale closure
      const draggedIds = draggedIdsRef.current
      const snapshot = beforeDragSnapshot.current
      const dropPosition = insertPositionRef.current

      if (!dropPosition || !snapshot || draggedIds.length === 0) {
        // Cleanup
        setActiveTicket(null)
        setDraggingTicketIds([])
        insertPositionRef.current = null
        setInsertPosition(null)
        beforeDragSnapshot.current = null
        draggedIdsRef.current = []
        return
      }

      // Find source column from snapshot
      const sourceColumn = snapshot.find((col) => col.tickets.some((t) => t.id === draggedIds[0]))

      if (!sourceColumn) {
        // Cleanup
        setActiveTicket(null)
        setDraggingTicketIds([])
        insertPositionRef.current = null
        setInsertPosition(null)
        beforeDragSnapshot.current = null
        draggedIdsRef.current = []
        return
      }

      const targetColumnId = dropPosition.columnId
      const insertIndex = dropPosition.rawIndex
      const isSameColumn = sourceColumn.id === targetColumnId
      const tabId = getTabId()

      // Block reorder when column has an active sort
      if (isSameColumn && getColumnSort(targetColumnId) !== 'manual') {
        showToast.info('Clear column sort to reorder manually', {
          description: 'Click the sort option in the column menu to remove sorting',
        })
        setActiveTicket(null)
        setDraggingTicketIds([])
        insertPositionRef.current = null
        setInsertPosition(null)
        beforeDragSnapshot.current = null
        draggedIdsRef.current = []
        return
      }

      // Delegate to unified action layer (handles optimistic update, resolution coupling,
      // undo registration, toast, API persistence, and error rollback)
      if (isSameColumn) {
        const allFromSameColumn = draggedIds.every((id) =>
          sourceColumn.tickets.some((t) => t.id === id),
        )
        if (allFromSameColumn) {
          // `insertIndex` counts the cards that are not being dragged. One
          // card takes that index; several land above the card that is there,
          // which the action wants as its index in the whole column.
          const targetIndex =
            draggedIds.length === 1
              ? insertIndex
              : columnIndexOfDrop(
                  sourceColumn.tickets.map((t) => t.id),
                  draggedIds,
                  insertIndex,
                )
          reorderTicketsAction({
            projectId,
            columnId: targetColumnId,
            ticketIds: draggedIds,
            targetIndex,
            tabId,
          })
        } else {
          // Mixed sources but dropping in same column — treat as move
          moveTicketsAction({
            projectId,
            ticketIds: draggedIds,
            toColumnId: targetColumnId,
            toIndex: insertIndex,
            tabId,
          })
        }
      } else {
        moveTicketsAction({
          projectId,
          ticketIds: draggedIds,
          toColumnId: targetColumnId,
          toIndex: insertIndex,
          tabId,
        })
      }

      // Cleanup
      setActiveTicket(null)
      setDraggingTicketIds([])
      insertPositionRef.current = null
      setInsertPosition(null)
      beforeDragSnapshot.current = null
      draggedIdsRef.current = []

      // Clear selection after multi-drag (unless user prefers to keep it)
      if (draggedIds.length > 1 && !useSettingsStore.getState().keepSelectionAfterAction) {
        useSelectionStore.getState().clearSelection()
      }
    },
    [projectId, projectKey, columns, setColumns, getColumnSort, queryClient],
  )

  // Show loading skeleton until Zustand hydrates from localStorage
  if (!_hasHydrated) {
    return (
      <div className="flex gap-4 h-full min-h-0 overflow-x-auto snap-x snap-mandatory md:snap-none pb-4">
        {Array.from({ length: 5 }).map((_, i) => (
          <div
            key={`skeleton-${i}`}
            className="flex w-72 flex-shrink-0 flex-col rounded-lg border border-zinc-800 bg-zinc-900/30 max-h-full min-h-0"
          >
            <div className="flex items-center justify-between px-3 py-2 border-b border-zinc-800">
              <div className="flex items-center gap-2">
                <div className="h-4 w-4 rounded bg-zinc-800 animate-pulse" />
                <div className="h-4 w-16 rounded bg-zinc-800 animate-pulse" />
                <div className="h-5 w-5 rounded-full bg-zinc-800 animate-pulse" />
              </div>
            </div>
            <div className="flex-1 p-2">
              <div className="flex items-center justify-center h-24 border-2 border-dashed border-zinc-800 rounded-lg">
                <span className="text-xs text-zinc-600">Loading...</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    )
  }

  const columnIds = filteredColumns.map((c) => c.id)

  return (
    <DndContext
      id="kanban-board-dnd"
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={() => {
        setActiveTicket(null)
        setActiveColumn(null)
        setDraggingTicketIds([])
        setInsertPosition(null)
        beforeDragSnapshot.current = null
        draggedIdsRef.current = []
      }}
    >
      {columns.length === 0 ? (
        <EmptyState
          icon={Layers}
          title="No columns yet"
          description="Create columns to organize your tickets on the board."
          action={{
            label: 'Create First Ticket',
            onClick: () => setCreateTicketOpen(true),
          }}
        />
      ) : (
        <SortableContext items={columnIds} strategy={horizontalListSortingStrategy}>
          <div className="flex gap-4 h-full min-h-0 overflow-x-auto snap-x snap-mandatory md:snap-none pb-4">
            {filteredColumns.map((column) => (
              <SortableColumn
                key={column.id}
                column={column}
                projectId={projectId}
                projectKey={projectKey}
                allColumns={columns}
                dragSelectionIds={draggingTicketIds}
                activeTicketId={activeTicket?.id ?? null}
                activeDragTarget={
                  insertPosition?.columnId === column.id ? insertPosition.index : null
                }
                activeSprintId={activeSprintId}
                isDraggingColumn={activeColumn?.id === column.id}
                canDragColumns={canManageBoard === true}
              />
            ))}
            <AddColumnButton
              projectId={projectId}
              projectKey={projectKey}
              pendingTicketIds={addColumnPendingTicketIds}
              onPendingTicketsHandled={() => {
                setAddColumnPendingTicketIds([])
                setDraggingTicketIds([])
              }}
            />
          </div>
        </SortableContext>
      )}

      <DragOverlay dropAnimation={null}>
        {activeColumn ? (
          <div
            className="w-72 opacity-90"
            style={{
              filter:
                'drop-shadow(0 8px 16px rgba(0,0,0,0.3)) drop-shadow(0 2px 4px rgba(0,0,0,0.2))',
            }}
          >
            <KanbanColumn
              column={activeColumn}
              projectId={projectId}
              projectKey={projectKey}
              allColumns={columns}
              isOverlay
            />
          </div>
        ) : activeTicket ? (
          draggingTicketIds.length > 1 ? (
            (() => {
              // Calculate how many background cards to show (max 3 behind the main card)
              const stackCount = Math.min(draggingTicketIds.length, 4)
              const cardWidth = 272

              return (
                <div
                  className="relative"
                  style={{
                    // Account for horizontal offset of fanned cards
                    width: cardWidth + (stackCount - 1) * 10,
                    marginLeft: (stackCount - 1) * 10,
                  }}
                >
                  {/* Fanned card stack - cards behind main card, offset to the left */}
                  {Array.from({ length: stackCount - 1 }, (_, i) => {
                    // i=0 is furthest back, higher i is closer to front
                    const reverseIndex = stackCount - 2 - i
                    const offset = (reverseIndex + 1) * 10
                    const rotation = (reverseIndex + 1) * -0.8
                    // Amber intensity increases toward front of stack
                    const amberOpacity = 0.06 + i * 0.02

                    return (
                      <div
                        key={`stack-${i}`}
                        className="absolute top-0 rounded-lg"
                        style={{
                          width: cardWidth,
                          height: '100%',
                          right: offset,
                          transform: `rotate(${rotation}deg)`,
                          transformOrigin: 'bottom right',
                          zIndex: i,
                          // Amber-tinted background matching selection state
                          background: `linear-gradient(135deg,
                            rgba(245, 158, 11, ${amberOpacity}) 0%,
                            rgba(217, 119, 6, ${amberOpacity * 0.8}) 100%)`,
                          // Amber border + outer glow
                          border: '1px solid rgba(245, 158, 11, 0.35)',
                          boxShadow: `
                            0 0 0 1px rgba(245, 158, 11, 0.15),
                            0 2px 4px rgba(0,0,0,0.3),
                            0 4px 8px rgba(0,0,0,0.2),
                            inset 0 1px 0 rgba(245, 158, 11, 0.1)
                          `,
                        }}
                      >
                        {/* Inner card surface */}
                        <div
                          className="absolute inset-[1px] rounded-[7px]"
                          style={{
                            background: `linear-gradient(180deg,
                              rgba(39, 39, 42, 0.95) 0%,
                              rgba(24, 24, 27, 0.98) 100%)`,
                          }}
                        />
                        {/* Amber edge highlight on left side (visible part) */}
                        <div
                          className="absolute left-0 top-2 bottom-2 w-[2px] rounded-full"
                          style={{
                            background: `linear-gradient(180deg,
                              rgba(251, 191, 36, 0.4) 0%,
                              rgba(245, 158, 11, 0.6) 50%,
                              rgba(251, 191, 36, 0.4) 100%)`,
                          }}
                        />
                      </div>
                    )
                  })}

                  {/* Main card - front of the stack */}
                  <div
                    className="relative rounded-lg"
                    style={{
                      width: cardWidth,
                      marginLeft: 'auto',
                      zIndex: stackCount,
                      // Amber selection ring matching the stack cards
                      boxShadow: `
                        0 0 0 2px rgba(245, 158, 11, 0.8),
                        0 0 12px rgba(245, 158, 11, 0.25),
                        0 8px 16px rgba(0,0,0,0.4),
                        0 2px 6px rgba(0,0,0,0.3)
                      `,
                    }}
                  >
                    <KanbanCard ticket={activeTicket} projectKey={projectKey} />

                    {/* Selection count badge */}
                    <div className="absolute -top-2.5 -right-2.5 z-20">
                      <div className="relative">
                        {/* Glow effect */}
                        <div className="absolute inset-0 bg-amber-500 rounded-full blur-md opacity-50" />
                        {/* Badge */}
                        <div
                          className="relative text-xs font-bold rounded-full h-7 w-7 flex items-center justify-center border"
                          style={{
                            background: 'linear-gradient(135deg, #fbbf24 0%, #d97706 100%)',
                            borderColor: 'rgba(251, 191, 36, 0.5)',
                            color: '#1c1917',
                            boxShadow:
                              '0 2px 8px rgba(217, 119, 6, 0.4), inset 0 1px 0 rgba(255,255,255,0.3)',
                          }}
                        >
                          {draggingTicketIds.length}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )
            })()
          ) : (
            <div
              className="w-[272px]"
              style={{
                filter:
                  'drop-shadow(0 8px 16px rgba(0,0,0,0.3)) drop-shadow(0 2px 4px rgba(0,0,0,0.2))',
              }}
            >
              <KanbanCard ticket={activeTicket} projectKey={projectKey} />
            </div>
          )
        ) : null}
      </DragOverlay>
    </DndContext>
  )
}
