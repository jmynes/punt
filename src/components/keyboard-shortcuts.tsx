'use client'

import { useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { getTabId } from '@/hooks/use-realtime'
import {
  moveTickets as moveTicketsAction,
  pasteTickets,
  reorderTickets as reorderTicketsAction,
} from '@/lib/actions'
import { deleteTickets } from '@/lib/actions/delete-tickets'
import { runRedo, runUndo } from '@/lib/actions/undo-dispatch'
import { isDemoMode } from '@/lib/demo/demo-config'
import { isEditableTarget } from '@/lib/keyboard-utils'
import { formatTicketId, formatTicketIds } from '@/lib/ticket-format'
import { getEffectiveDuration, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'
import type { TicketWithRelations } from '@/types'

export function KeyboardShortcuts() {
  const queryClient = useQueryClient()
  // Only subscribe to reactive state we need for re-renders
  const { getColumns } = useBoardStore()
  const activeProjectId = useUIStore((state) => state.activeProjectId)
  const selectedTicketIds = useSelectionStore((state) => state.selectedTicketIds)
  const activeTicketId = useUIStore((state) => state.activeTicketId)
  const createTicketOpen = useUIStore((state) => state.createTicketOpen)
  const openSinglePastedTicket = useSettingsStore((state) => state.openSinglePastedTicket)

  // Get columns for the active project
  const projectId = activeProjectId || ''
  const columns = getColumns(projectId)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  const [ticketsToDelete, setTicketsToDelete] = useState<TicketWithRelations[]>([])

  // Handle Ctrl+click to close modals/drawers (workaround for Radix not handling modifier clicks)
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (e.ctrlKey || e.metaKey) {
        // Check if clicking on an overlay (outside modal content)
        const target = e.target as HTMLElement
        const isOverlay = target.matches(
          '[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]',
        )

        if (isOverlay) {
          // Close any open drawer/modal
          if (activeTicketId) {
            useUIStore.getState().setActiveTicketId(null)
          }
          if (createTicketOpen) {
            useUIStore.getState().setCreateTicketOpen(false)
          }
        }
      }
    }

    window.addEventListener('click', handleClick)
    return () => window.removeEventListener('click', handleClick)
  }, [activeTicketId, createTicketOpen])

  // Get all tickets flat from columns (with defensive checks for corrupted data)
  const allTickets = columns?.flatMap((col) => col?.tickets ?? []) ?? []

  const handleDeleteSelected = useCallback(() => {
    const selectedIds = useSelectionStore.getState().getSelectedIds()
    const tickets = allTickets.filter((t) => selectedIds.includes(t.id))

    if (tickets.length === 0) return

    setTicketsToDelete(tickets)
    setShowDeleteConfirm(true)
  }, [allTickets])

  const confirmDelete = async () => {
    // Prepare tickets with column IDs for the action
    const tickets = ticketsToDelete.map((ticket) => ({
      ticket,
      columnId: ticket.columnId,
    }))

    await deleteTickets({
      queryClient,
      projectId,
      tickets,
      onComplete: () => {
        setShowDeleteConfirm(false)
        setTicketsToDelete([])
      },
    })
  }

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't handle shortcuts when typing in inputs
      if (isEditableTarget(e)) {
        return
      }

      // ? key: show keyboard shortcuts
      if (e.key === '?') {
        e.preventDefault()
        setShowShortcuts(true)
        return
      }

      // Delete key: prompt to delete selected tickets
      if (e.key === 'Delete' && selectedTicketIds.size > 0) {
        e.preventDefault()
        handleDeleteSelected()
        return
      }

      // Escape: clear selection or close delete dialog
      // Precedence: modal/drawer close (handled by Radix) > delete dialog > ticket deselection > role preview exit
      if (e.key === 'Escape') {
        // Skip if already handled by a Radix dialog/drawer
        if (e.defaultPrevented) return

        // Skip if a modal or drawer is open (they handle their own Escape)
        const uiState = useUIStore.getState()
        if (
          uiState.activeTicketId ||
          uiState.createTicketOpen ||
          uiState.createProjectOpen ||
          uiState.editProjectOpen ||
          uiState.sprintCreateOpen ||
          uiState.sprintEditOpen ||
          uiState.sprintCompleteOpen ||
          uiState.sprintStartOpen
        ) {
          return
        }

        if (showDeleteConfirm) {
          setShowDeleteConfirm(false)
          return
        }
        if (selectedTicketIds.size > 0) {
          useSelectionStore.getState().clearSelection()
          return
        }
      }

      // Arrow keys: move selected tickets up/down within their column
      if (selectedTicketIds.size > 0 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()

        const selectedIds = useSelectionStore.getState().getSelectedIds()
        if (selectedIds.length === 0) return

        // Find all selected tickets and their columns
        const selectedTicketsWithColumns: Array<{
          ticket: TicketWithRelations
          columnId: string
          currentIndex: number
        }> = []

        for (const column of columns) {
          for (let i = 0; i < column.tickets.length; i++) {
            const ticket = column.tickets[i]
            if (selectedIds.includes(ticket.id)) {
              selectedTicketsWithColumns.push({ ticket, columnId: column.id, currentIndex: i })
            }
          }
        }

        if (selectedTicketsWithColumns.length === 0) return

        // Group tickets by column
        const ticketsByColumn = new Map<string, typeof selectedTicketsWithColumns>()
        for (const item of selectedTicketsWithColumns) {
          const existing = ticketsByColumn.get(item.columnId) || []
          existing.push(item)
          ticketsByColumn.set(item.columnId, existing)
        }

        const tabId = getTabId()
        let reorderHappened = false
        const reorderedTicketIds: string[] = []

        // Reorder tickets in each column via unified action
        for (const [columnId, columnTickets] of ticketsByColumn.entries()) {
          const column = columns.find((c) => c.id === columnId)
          if (!column) continue

          columnTickets.sort((a, b) => a.currentIndex - b.currentIndex)
          const ticketIds = columnTickets.map((item) => item.ticket.id)
          const firstTicketIndex = columnTickets[0].currentIndex
          const lastTicketIndex = columnTickets[columnTickets.length - 1].currentIndex

          let targetIndex: number | null = null
          if (e.key === 'ArrowUp') {
            if (firstTicketIndex === 0) continue
            targetIndex = firstTicketIndex - 1
          } else {
            if (lastTicketIndex >= column.tickets.length - 1) continue
            targetIndex = ticketIds.length === 1 ? lastTicketIndex + 1 : lastTicketIndex + 2
          }

          if (targetIndex !== null) {
            reorderHappened = true
            reorderedTicketIds.push(...ticketIds)
            // Action handles: optimistic update, undo registration, API persistence, error rollback
            reorderTicketsAction({ projectId, columnId, ticketIds, targetIndex, tabId })
          }
        }

        // Show toast (action's toast is off by default for reorder)
        if (reorderHappened) {
          const allTickets = useBoardStore
            .getState()
            .getColumns(projectId)
            .flatMap((col) => col.tickets)
          const ticketKeys = reorderedTicketIds
            .map((id) => {
              const ticket = allTickets.find((t) => t.id === id)
              return ticket ? formatTicketId(ticket) : id
            })
            .filter(Boolean)

          const direction = e.key === 'ArrowUp' ? 'up' : 'down'
          showUndoRedoToast('success', {
            title:
              reorderedTicketIds.length === 1
                ? 'Ticket reordered'
                : `${reorderedTicketIds.length} tickets reordered`,
            description:
              reorderedTicketIds.length === 1
                ? `${ticketKeys[0]} moved ${direction}`
                : `${ticketKeys.join(', ')} moved ${direction}`,
            duration: getEffectiveDuration(5000),
          })
        }

        return
      }

      // Arrow keys: move selected tickets left/right between columns
      if (selectedTicketIds.size > 0 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()

        const selectionStore = useSelectionStore.getState()
        const selectedIds = selectionStore.getSelectedIds()
        if (selectedIds.length === 0) return

        // Find all selected tickets and their columns, tracking origin for position restoration
        const selectedTicketsWithColumns: Array<{
          ticket: TicketWithRelations
          columnId: string
          currentIndex: number
        }> = []

        for (const column of columns) {
          for (let i = 0; i < column.tickets.length; i++) {
            const ticket = column.tickets[i]
            if (selectedIds.includes(ticket.id)) {
              const origin = selectionStore.getTicketOrigin(ticket.id)
              if (!origin) {
                selectionStore.setTicketOrigin(ticket.id, { columnId: column.id, position: i })
              }
              selectedTicketsWithColumns.push({ ticket, columnId: column.id, currentIndex: i })
            }
          }
        }

        if (selectedTicketsWithColumns.length === 0) return

        // Group tickets by column
        const ticketsByColumn = new Map<string, typeof selectedTicketsWithColumns>()
        for (const item of selectedTicketsWithColumns) {
          const existing = ticketsByColumn.get(item.columnId) || []
          existing.push(item)
          ticketsByColumn.set(item.columnId, existing)
        }

        const tabId = getTabId()

        // Move tickets in each column via unified action
        for (const [columnId, columnTickets] of ticketsByColumn.entries()) {
          const column = columns.find((c) => c.id === columnId)
          if (!column) continue

          columnTickets.sort((a, b) => a.currentIndex - b.currentIndex)
          const ticketIds = columnTickets.map((item) => item.ticket.id)
          const sortedColumns = [...columns].sort((a, b) => a.order - b.order)
          const currentColumnIndex = sortedColumns.findIndex((c) => c.id === columnId)

          const direction = e.key === 'ArrowLeft' ? -1 : 1
          const targetColumnIndex = currentColumnIndex + direction
          if (targetColumnIndex < 0 || targetColumnIndex >= sortedColumns.length) continue

          const targetColumn = sortedColumns[targetColumnIndex]

          // Check if tickets are returning to their origin column for position restoration
          const allHaveOriginInTarget = ticketIds.every((id) => {
            const origin = selectionStore.getTicketOrigin(id)
            return origin?.columnId === targetColumn.id
          })

          let targetPosition: number
          if (allHaveOriginInTarget && ticketIds.length > 0) {
            const firstTicketOrigin = selectionStore.getTicketOrigin(ticketIds[0])
            targetPosition = firstTicketOrigin?.position ?? targetColumn.tickets.length
          } else {
            targetPosition = targetColumn.tickets.length
          }

          // Action handles: optimistic update, resolution coupling, undo, toast, API, error rollback
          moveTicketsAction({
            projectId,
            ticketIds,
            toColumnId: targetColumn.id,
            toIndex: targetPosition,
            tabId,
          })
        }

        return
      }

      // Ctrl/Cmd + C: Copy selected tickets
      // Skip if drawer is open to allow normal text selection/copying in the drawer
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'c' || e.key === 'C') &&
        selectedTicketIds.size > 0 &&
        !activeTicketId // Don't copy tickets if drawer is open
      ) {
        e.preventDefault()
        useSelectionStore.getState().copySelected()
        const columnsSnapshot = useBoardStore.getState().getColumns(projectId)
        const ticketKeys = formatTicketIds(columnsSnapshot, Array.from(selectedTicketIds))
        const count = selectedTicketIds.size
        showToast.success(count === 1 ? 'Ticket copied' : `${count} tickets copied`, {
          description: ticketKeys.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
          duration: showToast.DURATION.SHORT,
        })
        return
      }

      // Ctrl/Cmd + V: Paste copied tickets
      if ((e.ctrlKey || e.metaKey) && (e.key === 'v' || e.key === 'V')) {
        e.preventDefault()
        pasteTickets({
          projectId,
          columns,
          openSinglePastedTicket,
        })
        return
      }

      // Ctrl/Cmd + I: Toggle Claude Chat panel (demo mode has no chat)
      if (!isDemoMode() && (e.ctrlKey || e.metaKey) && (e.key === 'i' || e.key === 'I')) {
        e.preventDefault()
        useUIStore.getState().toggleChatPanel()
        return
      }

      // Block undo/redo when a modal is open to prevent accidental
      // board modifications while the user is interacting with overlay content.
      // The ticket detail drawer is excluded — drawer edits push to the undo
      // store, so Ctrl+Z/Y should work while the drawer is open.
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key === 'z' || e.key === 'Z' || e.key === 'y' || e.key === 'Y')
      ) {
        const uiState = useUIStore.getState()
        if (
          uiState.createTicketOpen ||
          uiState.createProjectOpen ||
          uiState.editProjectOpen ||
          uiState.sprintCreateOpen ||
          uiState.sprintEditOpen ||
          uiState.sprintCompleteOpen ||
          uiState.sprintStartOpen
        ) {
          e.preventDefault()
          return
        }
      }

      // Check for Ctrl/Cmd + Z (Undo) - must check before redo to avoid conflicts
      if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
        e.preventDefault()
        // One undo or redo at a time, each holding the lock until the server
        // has answered (undo-dispatch.ts)
        void runUndo(queryClient)
      }

      // Check for Ctrl/Cmd + Y or Ctrl/Cmd + Shift + Z (Redo)
      // Note: When Shift is pressed, the key is uppercase 'Z', so we check for that
      const isRedo =
        ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Z')

      if (isRedo) {
        e.preventDefault()
        void runRedo(queryClient)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
    // Note: Don't copy tickets if drawer is open
  }, [
    selectedTicketIds,
    openSinglePastedTicket,
    showDeleteConfirm,
    columns,
    handleDeleteSelected,
    activeTicketId,
    projectId,
    queryClient,
  ])

  return (
    <>
      <ConfirmDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        title={`Delete ${ticketsToDelete.length === 1 ? 'ticket' : `${ticketsToDelete.length} tickets`}?`}
        description={
          ticketsToDelete.length === 1 ? (
            <>
              Are you sure you want to delete{' '}
              <span className="font-semibold text-zinc-300">{ticketsToDelete[0]?.title}</span>?
            </>
          ) : (
            <>
              Are you sure you want to delete these {ticketsToDelete.length} tickets? This action
              can be undone with Ctrl+Z.
            </>
          )
        }
        confirmLabel="Delete"
        actionVariant="destructive"
        onConfirm={confirmDelete}
      />

      <Dialog open={showShortcuts} onOpenChange={setShowShortcuts}>
        <DialogContent className="bg-zinc-950 border-zinc-800 max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-zinc-100">Keyboard Shortcuts</DialogTitle>
            <DialogDescription className="text-zinc-400">
              Press{' '}
              <kbd className="px-2 py-1 text-xs font-semibold text-zinc-300 bg-zinc-800 border border-zinc-700 rounded">
                ?
              </kbd>{' '}
              to toggle this dialog
            </DialogDescription>
          </DialogHeader>
          <div className="mt-4 space-y-6">
            {/* Navigation */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Navigation</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Search tickets</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">K</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Switch between view tabs</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Shift
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Left</span>
                    </kbd>
                    <span className="text-zinc-400">/</span>
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowRight className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Right</span>
                    </kbd>
                  </div>
                </div>
              </div>
            </div>

            {/* Selection */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Selection</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Select multiple tickets</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Click
                    </kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Select range</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Shift
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Click
                    </kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Clear selection</span>
                  <kbd className="shrink-0 px-2 py-1 text-xs font-semibold text-zinc-300 bg-zinc-800 border border-zinc-700 rounded">
                    Esc
                  </kbd>
                </div>
              </div>
            </div>

            {/* Actions */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Actions</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Copy selected tickets</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">C</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Paste copied tickets</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">V</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Open Claude Chat</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">I</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Delete selected tickets</span>
                  <kbd className="shrink-0 px-2 py-1 text-xs font-semibold text-zinc-300 bg-zinc-800 border border-zinc-700 rounded">
                    Delete
                  </kbd>
                </div>
              </div>
            </div>

            {/* Move Tickets */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Move Tickets</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Reorder selected tickets up/down</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowUp className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Up</span>
                    </kbd>
                    <span className="text-zinc-400">/</span>
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowDown className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Down</span>
                    </kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Move selected tickets between columns</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowLeft className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Left</span>
                    </kbd>
                    <span className="text-zinc-400">/</span>
                    <kbd className="p-1 bg-zinc-800 border border-zinc-700 rounded inline-flex items-center justify-center">
                      <ArrowRight className="w-4 h-4" aria-hidden="true" />
                      <span className="sr-only">Right</span>
                    </kbd>
                  </div>
                </div>
              </div>
            </div>

            {/* Save / Undo / Redo */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Save / Undo / Redo</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Save changes (in forms/drawers)</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">S</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Undo last action</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">Z</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Redo</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">Y</kbd>
                  </div>
                </div>
                <div className="flex items-center gap-4">
                  <span className="flex-1">Redo (alternative)</span>
                  <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold text-zinc-300">
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Ctrl / Cmd
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">
                      Shift
                    </kbd>
                    <span className="text-sm text-zinc-400">+</span>
                    <kbd className="px-2 py-1 bg-zinc-800 border border-zinc-700 rounded">Z</kbd>
                  </div>
                </div>
              </div>
            </div>

            {/* Help */}
            <div>
              <h3 className="text-sm font-semibold text-zinc-200 mb-2">Help</h3>
              <div className="space-y-2 text-sm text-zinc-400">
                <div className="flex items-center gap-4">
                  <span className="flex-1">Show keyboard shortcuts</span>
                  <kbd className="shrink-0 px-2 py-1 text-xs font-semibold text-zinc-300 bg-zinc-800 border border-zinc-700 rounded">
                    ?
                  </kbd>
                </div>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}
