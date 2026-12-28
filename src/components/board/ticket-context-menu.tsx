'use client'

import { useQueryClient } from '@tanstack/react-query'
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Bug,
  CalendarMinus,
  CalendarPlus,
  Check,
  CheckCircle2,
  CheckSquare,
  ChevronRight,
  ClipboardCopy,
  ClipboardPaste,
  FolderOpen,
  Hash,
  Layers,
  Lightbulb,
  Link2,
  List,
  Pencil,
  Plus,
  Send,
  Shapes,
  Target,
  Trash2,
  UserCheck,
  User as UserIcon,
  Zap,
} from 'lucide-react'
import {
  cloneElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import { PriorityBadge } from '@/components/common/priority-badge'
import { resolutionConfig } from '@/components/common/resolution-badge'
import { LinkTicketDialog } from '@/components/tickets/link-ticket-dialog'
import { MoveToProjectDialog } from '@/components/tickets/move-to-project-dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { sprintKeys, useProjectSprints } from '@/hooks/queries/use-sprints'
import { useTicketLinks } from '@/hooks/queries/use-ticket-links'
import { ticketKeys as ticketQueryKeys, updateTicketAPI } from '@/hooks/queries/use-tickets'
import { useCurrentUser, useProjectMembers } from '@/hooks/use-current-user'
import { getTabId } from '@/hooks/use-realtime'
import { useStoryPointScale } from '@/hooks/use-story-points'
import {
  moveTickets as moveTicketsAction,
  pasteTickets,
  updateTickets as updateTicketsAction,
} from '@/lib/actions'
import { deleteTickets } from '@/lib/actions/delete-tickets'
import {
  columnsOfTickets,
  type EdgePosition,
  type EdgeSection,
  edgeSections,
  sendTicketsToColumnEdge,
  sendTicketsToSectionEdge,
} from '@/lib/actions/send-to-edge'
import { sectionKey } from '@/lib/section-drop'
import { showManualOrder } from '@/lib/section-sort'
import { getColumnIcon, getStatusIcon } from '@/lib/status-icons'
import { formatTicketIds } from '@/lib/ticket-format'
import { getEffectiveDuration, rawToast, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { cn, getAvatarColor, getInitials } from '@/lib/utils'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'
import { useUndoStore } from '@/stores/undo-store'
import type {
  ColumnWithTickets,
  IssueType,
  Resolution,
  SprintSummary,
  TicketWithRelations,
} from '@/types'
import { ISSUE_TYPES, RESOLUTIONS } from '@/types'

const typeMenuConfig: Record<
  IssueType,
  { label: string; icon: React.ComponentType<{ className?: string }>; color: string }
> = {
  epic: { label: 'Epic', icon: Zap, color: 'text-purple-400' },
  story: { label: 'Story', icon: Lightbulb, color: 'text-green-400' },
  task: { label: 'Task', icon: CheckSquare, color: 'text-blue-400' },
  bug: { label: 'Bug', icon: Bug, color: 'text-red-400' },
  subtask: { label: 'Subtask', icon: Layers, color: 'text-cyan-400' },
}

type MenuProps = {
  ticket: TicketWithRelations
  children: React.ReactElement
  /** Controls which move options appear: 'board' shows only top/bottom of column. */
  view?: 'board' | 'list'
}

export function TicketContextMenu({ ticket, children, view = 'list' }: MenuProps) {
  const [open, setOpen] = useState(false)
  const [coords, setCoords] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [adjustedCoords, setAdjustedCoords] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [adjustedSubmenuCoords, setAdjustedSubmenuCoords] = useState<{
    x: number
    y: number
  } | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const submenuRef = useRef<HTMLDivElement | null>(null)

  const { getColumns } = useBoardStore()
  const { getProject } = useProjectsStore()
  // Use the ticket's projectId directly instead of relying on activeProjectId from UI store
  // This ensures we always use the correct project context
  const projectId = ticket.projectId
  const project = getProject(projectId)
  const columns = getColumns(projectId)
  // Call hooks unconditionally at top level for reactivity
  const _boardState = useBoardStore()
  const _undoStoreState = useUndoStore()
  const _uiStoreState = useUIStore()
  const selection = useSelectionStore()
  // Use static getState() for imperative API access
  const board = useBoardStore.getState()
  const undoStore = useUndoStore.getState()
  const uiStore = useUIStore.getState()
  const selectionApi = useSelectionStore.getState()
  const _shortcutsApi = uiStore
  const currentUser = useCurrentUser()
  const members = useProjectMembers(projectId)
  const sortedMembers = useMemo(
    () => [...members].sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  )
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<TicketWithRelations[]>([])
  const [showMoveToProject, setShowMoveToProject] = useState(false)
  const [showLinkDialog, setShowLinkDialog] = useState(false)
  const [showCustomPoints, setShowCustomPoints] = useState(false)
  const [customPointsValue, setCustomPointsValue] = useState('')
  const customPointsInputRef = useRef<HTMLInputElement | null>(null)
  // Track if component has mounted to avoid hydration mismatch
  const [isMounted, setIsMounted] = useState(false)

  const selectedIds = useMemo(() => {
    const selectionState = useSelectionStore.getState ? useSelectionStore.getState() : selection
    const getIds =
      (selectionState as { getSelectedIds?: () => string[] }).getSelectedIds || (() => [])
    const ids = getIds()
    return ids.length > 0 ? ids : [ticket.id]
  }, [selection, ticket.id])

  const multi = selectedIds.length > 1
  const [submenu, setSubmenu] = useState<null | {
    id: 'priority' | 'assign' | 'send' | 'points' | 'sprint' | 'resolution' | 'type' | 'move'
    anchor: { x: number; y: number; height: number; left: number }
  }>(null)

  // Query client for invalidating sprint/ticket queries after sprint changes
  const queryClient = useQueryClient()

  // Get the active story point scale for this project
  const { values: storyPointValues, scale: storyPointScaleType } = useStoryPointScale(projectId)

  // Fetch sprints for add to sprint menu
  const { data: sprints = [] } = useProjectSprints(projectId)
  // Fetch existing links only when the link dialog is open (lazy load, single ticket only)
  const { data: existingLinks = [] } = useTicketLinks(projectId, ticket.id, {
    enabled: showLinkDialog && !multi,
  })
  // Resolve selected IDs to full ticket objects for the link dialog
  const selectedTicketsForLink = useMemo(() => {
    if (!showLinkDialog) return []
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    return selectedIds
      .map((id: string) => allTickets.find((t: TicketWithRelations) => t.id === id))
      .filter(Boolean) as TicketWithRelations[]
  }, [showLinkDialog, selectedIds, columns])
  const hasActiveSprint = useMemo(() => sprints.some((s) => s.status === 'active'), [sprints])
  const availableSprints = useMemo(() => {
    const activePlanningsprints = sprints.filter(
      (s) => s.status === 'active' || s.status === 'planning',
    )
    // Filter out sprints where ALL selected tickets are already in that sprint
    return activePlanningsprints.filter((sprint) => {
      const allTicketsInThisSprint = selectedIds.every((id: string) => {
        const t = columns
          .flatMap((c: ColumnWithTickets) => c.tickets)
          .find((t: TicketWithRelations) => t.id === id)
        return t?.sprintId === sprint.id
      })
      return !allTicketsInThisSprint
    })
  }, [sprints, selectedIds, columns])

  // The selected tickets, and the lists the Move menu can send them to the top of
  const edgeSelection = useMemo(() => {
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    return selectedIds
      .map((id: string) => allTickets.find((t: TicketWithRelations) => t.id === id))
      .filter(Boolean) as TicketWithRelations[]
  }, [selectedIds, columns])
  const moveSections = useMemo(() => edgeSections(sprints, edgeSelection), [sprints, edgeSelection])

  // Set mounted state after hydration to enable client-only features
  useEffect(() => {
    setIsMounted(true)
  }, [])

  // Adjust main menu position to stay within viewport
  useLayoutEffect(() => {
    if (!open || !menuRef.current) return

    const menu = menuRef.current
    const rect = menu.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const padding = 8

    let x = coords.x
    let y = coords.y

    // Flip horizontally if menu extends beyond right edge
    if (x + rect.width > viewportWidth - padding) {
      x = Math.max(padding, viewportWidth - rect.width - padding)
    }

    // Flip vertically if menu extends beyond bottom edge
    if (y + rect.height > viewportHeight - padding) {
      y = Math.max(padding, viewportHeight - rect.height - padding)
    }

    setAdjustedCoords({ x, y })
  }, [open, coords])

  // Adjust submenu position to stay within viewport
  useLayoutEffect(() => {
    if (!submenu || !submenuRef.current) {
      setAdjustedSubmenuCoords(null)
      return
    }

    const menu = submenuRef.current
    const rect = menu.getBoundingClientRect()
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const padding = 8

    let x = submenu.anchor.x + 2
    let y = submenu.anchor.y

    // Flip horizontally if submenu extends beyond right edge
    if (x + rect.width > viewportWidth - padding) {
      // Position to the left of the parent menu instead (left edge of parent - submenu width - gap)
      x = submenu.anchor.left - rect.width - 2
      // Ensure it doesn't go off the left edge
      if (x < padding) {
        x = padding
      }
    }

    // Flip vertically if submenu extends beyond bottom edge
    if (y + rect.height > viewportHeight - padding) {
      y = Math.max(padding, viewportHeight - rect.height - padding)
    }

    setAdjustedSubmenuCoords({ x, y })
  }, [submenu])

  // Close on escape key
  useEffect(() => {
    if (!open) return
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('keydown', handleEsc)
    }
  }, [open])

  const ensureSelection = useCallback(() => {
    const isSelected = selectionApi.isSelected || (() => false)
    const selectTicket = selectionApi.selectTicket || (() => {})
    if (!isSelected(ticket.id)) {
      selectTicket(ticket.id)
    }
  }, [selectionApi, ticket.id])

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      ensureSelection()
      setOpen(true)
      setCoords({ x: e.clientX, y: e.clientY })
      setSubmenu(null)
      ;(children.props as { onContextMenu?: (e: React.MouseEvent) => void })?.onContextMenu?.(e)
    },
    [children, ensureSelection],
  )

  const doCopy = () => {
    const copySelected = selectionApi.copySelected || (() => {})
    const getIds = selectionApi.getSelectedIds || (() => [])
    copySelected()
    const ids = getIds()
    const ticketKeys = formatTicketIds(columns, ids)
    const count = ids.length
    showToast.success(count === 1 ? 'Ticket copied' : `${count} tickets copied`, {
      description: ticketKeys.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: showToast.DURATION.SHORT,
    })
    setOpen(false)
    setSubmenu(null)
  }

  const doPaste = () => {
    pasteTickets({
      projectId,
      columns,
      onComplete: () => {
        setOpen(false)
        setSubmenu(null)
      },
    })
  }

  const doSendTo = (toColumnId: string) => {
    const movableIds = selectedIds.filter((id: string) => {
      const current = columns
        .flatMap((c: ColumnWithTickets) => c.tickets)
        .find((t: TicketWithRelations) => t.id === id)
      return current && current.columnId !== toColumnId
    })
    if (movableIds.length === 0) return

    // Unified action handles: optimistic update, resolution coupling, undo, toast, batch API, rollback
    moveTicketsAction({
      projectId,
      ticketIds: movableIds,
      toColumnId,
      tabId: getTabId(),
    })

    setOpen(false)
    setSubmenu(null)
  }

  const doDelete = () => {
    const ticketsToDelete: TicketWithRelations[] = []
    for (const col of columns) {
      for (const t of col.tickets) {
        if (selectedIds.includes(t.id)) ticketsToDelete.push(t)
      }
    }
    if (ticketsToDelete.length === 0) return
    setPendingDelete(ticketsToDelete)
    setShowDeleteConfirm(true)
    setOpen(false)
    setSubmenu(null)
  }

  const doPriority = (priority: TicketWithRelations['priority']) => {
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    const updates = selectedIds
      .map((id: string) => {
        const current = allTickets.find((t: TicketWithRelations) => t.id === id)
        if (!current || current.priority === priority) return null
        return { ticketId: id, changes: { priority } as Partial<TicketWithRelations> }
      })
      .filter(Boolean) as Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
    if (updates.length === 0) return

    updateTicketsAction({ projectId, updates, tabId: getTabId() })

    const ticketKeys = formatTicketIds(
      columns,
      updates.map((u) => u.ticketId),
    )
    rawToast.success(
      updates.length === 1 ? 'Priority updated' : `${updates.length} priorities updated`,
      {
        description: updates.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
        duration: getEffectiveDuration(3000),
      },
    )

    setOpen(false)
    setSubmenu(null)
  }

  const doType = (type: IssueType) => {
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    const updates = selectedIds
      .map((id: string) => {
        const current = allTickets.find((t: TicketWithRelations) => t.id === id)
        if (!current || current.type === type) return null
        return { ticketId: id, changes: { type } as Partial<TicketWithRelations> }
      })
      .filter(Boolean) as Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
    if (updates.length === 0) return

    updateTicketsAction({ projectId, updates, tabId: getTabId() })

    const ticketKeys = formatTicketIds(
      columns,
      updates.map((u) => u.ticketId),
    )
    rawToast.success(updates.length === 1 ? 'Type updated' : `${updates.length} types updated`, {
      description: updates.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: getEffectiveDuration(3000),
    })

    setOpen(false)
    setSubmenu(null)
  }

  const doResolution = (resolution: Resolution | null) => {
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    const updates = selectedIds
      .map((id: string) => {
        const current = allTickets.find((t: TicketWithRelations) => t.id === id)
        if (!current || current.resolution === resolution) return null
        return { ticketId: id, changes: { resolution } as Partial<TicketWithRelations> }
      })
      .filter(Boolean) as Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
    if (updates.length === 0) return

    // Action handles resolution coupling: auto-move to done column, resolvedAt sync
    updateTicketsAction({ projectId, updates, tabId: getTabId() })

    const ticketKeys = formatTicketIds(
      columns,
      updates.map((u) => u.ticketId),
    )
    const msg =
      updates.length === 1
        ? resolution
          ? `Resolution set to ${resolution}`
          : 'Resolution cleared'
        : resolution
          ? `${updates.length} tickets set to ${resolution}`
          : `Resolution cleared from ${updates.length} tickets`
    rawToast.success(msg, {
      description: updates.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: getEffectiveDuration(3000),
    })

    setOpen(false)
    setSubmenu(null)
  }

  const doAssign = (userId: string | null) => {
    const user = members.find((m) => m.id === userId) || null
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    const updates = selectedIds
      .map((id: string) => {
        const current = allTickets.find((t: TicketWithRelations) => t.id === id)
        if (!current) return null
        if ((current.assigneeId || null) === userId) return null
        return {
          ticketId: id,
          changes: {
            assignee: user ?? null,
            assigneeId: user?.id ?? null,
          } as Partial<TicketWithRelations>,
        }
      })
      .filter(Boolean) as Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
    if (updates.length === 0) return

    updateTicketsAction({ projectId, updates, tabId: getTabId() })

    const ticketKeys = formatTicketIds(
      columns,
      updates.map((u) => u.ticketId),
    )
    const msg =
      updates.length === 1
        ? user
          ? `Assigned to ${user.name}`
          : 'Unassigned'
        : user
          ? `Assigned ${updates.length} tickets to ${user.name}`
          : `Unassigned ${updates.length} tickets`
    rawToast.success(msg, {
      description: updates.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: getEffectiveDuration(3000),
    })

    setOpen(false)
    setSubmenu(null)
  }

  const doPoints = (points: number | null) => {
    const allTickets = columns.flatMap((c: ColumnWithTickets) => c.tickets)
    const updates = selectedIds
      .map((id: string) => {
        const current = allTickets.find((t: TicketWithRelations) => t.id === id)
        if (!current) return null
        if ((current.storyPoints ?? null) === points) return null
        return { ticketId: id, changes: { storyPoints: points } as Partial<TicketWithRelations> }
      })
      .filter(Boolean) as Array<{ ticketId: string; changes: Partial<TicketWithRelations> }>
    if (updates.length === 0) return

    updateTicketsAction({ projectId, updates, tabId: getTabId() })

    const ticketKeys = formatTicketIds(
      columns,
      updates.map((u) => u.ticketId),
    )
    const msg =
      updates.length === 1
        ? points !== null
          ? `Set to ${points} point${points === 1 ? '' : 's'}`
          : 'Points cleared'
        : points !== null
          ? `Set ${updates.length} tickets to ${points} point${points === 1 ? '' : 's'}`
          : `Cleared points from ${updates.length} tickets`
    rawToast.success(msg, {
      description: updates.length === 1 ? ticketKeys[0] : ticketKeys.join(', '),
      duration: getEffectiveDuration(3000),
    })

    setOpen(false)
    setSubmenu(null)
  }

  const doRemoveFromSprint = () => {
    const updateTicket = board.updateTicket || (() => {})

    // Get tickets that are in a sprint
    const ticketsInSprint: { ticket: TicketWithRelations; sprintName: string }[] = []
    for (const id of selectedIds) {
      const current = columns
        .flatMap((c: ColumnWithTickets) => c.tickets)
        .find((t: TicketWithRelations) => t.id === id)
      if (current?.sprintId && current.sprint?.name) {
        ticketsInSprint.push({ ticket: current, sprintName: current.sprint.name })
      }
    }

    if (ticketsInSprint.length === 0) return

    // Capture original sprint IDs for undo (sprintId is guaranteed non-null since we filtered above)
    const originalSprintIds = ticketsInSprint.map(({ ticket, sprintName }) => ({
      ticketId: ticket.id,
      sprintId: ticket.sprintId as string,
      sprintName,
    }))

    // Get the sprint name(s) for the toast message
    const uniqueSprintNames = [...new Set(originalSprintIds.map((t) => t.sprintName))]
    const fromLabel =
      uniqueSprintNames.length === 1 ? uniqueSprintNames[0] : `${uniqueSprintNames.length} sprints`

    // Optimistic update - remove sprint from all selected tickets
    for (const { ticket } of ticketsInSprint) {
      updateTicket(projectId, ticket.id, { sprintId: null, sprint: null })
    }

    const ticketKeys = formatTicketIds(
      columns,
      ticketsInSprint.map(({ ticket }) => ticket.id),
    )
    const count = ticketsInSprint.length

    // Prepare sprint moves for undo store
    const moves = originalSprintIds.map(({ ticketId, sprintId }) => ({
      ticketId,
      fromSprintId: sprintId,
      toSprintId: null,
    }))

    showUndoRedoToast('success', {
      title:
        count === 1
          ? `${ticketKeys[0]} removed from sprint`
          : `${count} tickets removed from sprint`,
      description: count === 1 ? 'Sent to Backlog' : `${ticketKeys.join(', ')} — sent to Backlog`,
      duration: getEffectiveDuration(5000),
    })

    // Register in undo store
    const undoState = useUndoStore.getState ? useUndoStore.getState() : undoStore
    undoState.pushSprintMove(projectId, moves, fromLabel, 'Backlog')

    // Clear selection after cross-table move (unless user prefers to keep it)
    if (ticketsInSprint.length > 1 && !useSettingsStore.getState().keepSelectionAfterAction) {
      selection.clearSelection()
    }
    // Persist to API
    ;(async () => {
      try {
        for (const { ticket } of ticketsInSprint) {
          await updateTicketAPI(projectId, ticket.id, { sprintId: null })
        }
        // Invalidate sprint and ticket queries so other views reflect the change
        queryClient.invalidateQueries({ queryKey: sprintKeys.byProject(projectId) })
        queryClient.invalidateQueries({ queryKey: ticketQueryKeys.byProject(projectId) })
      } catch (err) {
        console.error('Failed to persist sprint removal:', err)
      }
    })()

    setOpen(false)
    setSubmenu(null)
  }

  const doAddToSprint = (targetSprint: SprintSummary) => {
    const updateTicket = board.updateTicket || (() => {})

    // Get tickets that are NOT already in the target sprint
    const ticketsToAdd: {
      ticket: TicketWithRelations
      fromSprintId: string | null
      fromSprintName: string | null
    }[] = []
    for (const id of selectedIds) {
      const current = columns
        .flatMap((c: ColumnWithTickets) => c.tickets)
        .find((t: TicketWithRelations) => t.id === id)
      if (current && current.sprintId !== targetSprint.id) {
        ticketsToAdd.push({
          ticket: current,
          fromSprintId: current.sprintId,
          fromSprintName: current.sprint?.name ?? null,
        })
      }
    }

    if (ticketsToAdd.length === 0) return

    // Capture original sprint IDs for undo
    const originalSprintIds = ticketsToAdd.map(({ ticket, fromSprintId, fromSprintName }) => ({
      ticketId: ticket.id,
      fromSprintId,
      fromSprintName,
    }))

    // Get the from label for the toast message
    const uniqueFromNames = [...new Set(originalSprintIds.map((t) => t.fromSprintName))]
    const fromLabel =
      uniqueFromNames.length === 1
        ? (uniqueFromNames[0] ?? 'Backlog')
        : uniqueFromNames.every((n) => n === null)
          ? 'Backlog'
          : 'multiple locations'

    // Optimistic update - add to sprint
    for (const { ticket } of ticketsToAdd) {
      updateTicket(projectId, ticket.id, {
        sprintId: targetSprint.id,
        sprint: {
          id: targetSprint.id,
          name: targetSprint.name,
          status: targetSprint.status,
          startDate: targetSprint.startDate,
          endDate: targetSprint.endDate,
        },
      })
    }

    const ticketKeys = formatTicketIds(
      columns,
      ticketsToAdd.map(({ ticket }) => ticket.id),
    )
    const count = ticketsToAdd.length

    // Prepare sprint moves for undo store
    const moves = originalSprintIds.map(({ ticketId, fromSprintId }) => ({
      ticketId,
      fromSprintId,
      toSprintId: targetSprint.id,
    }))

    showUndoRedoToast('success', {
      title:
        count === 1
          ? `${ticketKeys[0]} added to ${targetSprint.name}`
          : `${count} tickets added to ${targetSprint.name}`,
      description: count === 1 ? undefined : ticketKeys.join(', '),
      duration: getEffectiveDuration(5000),
    })

    // Register in undo store
    const undoState = useUndoStore.getState ? useUndoStore.getState() : undoStore
    undoState.pushSprintMove(projectId, moves, fromLabel, targetSprint.name)

    // Clear selection after cross-table move (unless user prefers to keep it)
    if (ticketsToAdd.length > 1 && !useSettingsStore.getState().keepSelectionAfterAction) {
      selection.clearSelection()
    }
    // Persist to API
    ;(async () => {
      try {
        for (const { ticket } of ticketsToAdd) {
          await updateTicketAPI(projectId, ticket.id, { sprintId: targetSprint.id })
        }
        // Invalidate sprint and ticket queries so other views reflect the change
        queryClient.invalidateQueries({ queryKey: sprintKeys.byProject(projectId) })
        queryClient.invalidateQueries({ queryKey: ticketQueryKeys.byProject(projectId) })
      } catch (err) {
        console.error('Failed to persist sprint addition:', err)
      }
    })()

    setOpen(false)
    setSubmenu(null)
  }

  const doCreateSprint = () => {
    uiStore.setSprintCreateOpen(true)
    setOpen(false)
    setSubmenu(null)
  }

  /** Save scroll positions of all scrollable ancestors and restore after next paint. */
  /**
   * Board: send each selected card to the top or bottom of its own column
   * (the list the menu's heading names). See src/lib/actions/send-to-edge.ts.
   */
  const doSendToColumnEdge = (position: EdgePosition) => {
    // A sorted column would not show where the card went
    for (const column of columnsOfTickets(columns, selectedIds)) {
      board.setColumnSort?.(column.id, 'manual')
    }

    void sendTicketsToColumnEdge({ projectId, ticketIds: selectedIds, position, tabId: getTabId() })

    const ticketKeys = formatTicketIds(columns, selectedIds)
    const count = ticketKeys.length
    showUndoRedoToast('success', {
      title:
        count === 1
          ? `${ticketKeys[0]} sent to ${position}`
          : `${count} tickets sent to ${position}`,
      description: count === 1 ? `Moved to ${position} of column` : ticketKeys.join(', '),
      duration: getEffectiveDuration(3000),
    })

    setOpen(false)
    setSubmenu(null)
  }

  /**
   * Table: send every selected row to the top or bottom of the section the
   * heading names. Rows of another section join it.
   */
  const doSendToSectionEdge = (section: EdgeSection, position: EdgePosition) => {
    // Show the manual order: clear the column-header sort that is in effect
    // for the section, which with the unified sort is the one all sections
    // share (src/lib/section-sort.ts)
    const sortCleared = showManualOrder(sectionKey(section.sprintId))

    const targetSprint = sprints.find((s) => s.id === section.sprintId)
    const joins = edgeSelection.filter((t) => (t.sprintId ?? null) !== section.sprintId).length

    void sendTicketsToSectionEdge({
      projectId,
      ticketIds: selectedIds,
      targetSprintId: section.sprintId,
      targetSprintName: section.name,
      targetSprint: targetSprint
        ? {
            id: targetSprint.id,
            name: targetSprint.name,
            status: targetSprint.status,
            startDate: targetSprint.startDate,
            endDate: targetSprint.endDate,
          }
        : null,
      position,
      tabId: getTabId(),
    })
      .then(() => {
        if (joins === 0) return
        queryClient.invalidateQueries({ queryKey: sprintKeys.byProject(projectId) })
        queryClient.invalidateQueries({ queryKey: ticketQueryKeys.byProject(projectId) })
      })
      .catch((err) => {
        console.error('Failed to persist send-to-section:', err)
        // The table may be ahead of the server now: show what is stored
        queryClient.invalidateQueries({ queryKey: ticketQueryKeys.byProject(projectId) })
      })

    const ticketKeys = formatTicketIds(columns, selectedIds)
    const count = ticketKeys.length
    showUndoRedoToast('success', {
      title:
        count === 1
          ? `${ticketKeys[0]} sent to ${position} of ${section.name}`
          : `${count} tickets sent to ${position} of ${section.name}`,
      description:
        [count > 1 ? ticketKeys.join(', ') : null, sortCleared ? 'Sort cleared to show it' : null]
          .filter(Boolean)
          .join(' — ') || undefined,
      duration: getEffectiveDuration(joins > 0 ? 5000 : 3000),
    })

    // Clear selection after cross-table move (unless user prefers to keep it)
    if (joins > 1 && !useSettingsStore.getState().keepSelectionAfterAction) {
      selection.clearSelection()
    }

    setOpen(false)
    setSubmenu(null)
  }

  const confirmDeleteNow = async () => {
    const ticketsToDelete = pendingDelete
    if (ticketsToDelete.length === 0) return

    // Prepare tickets with column IDs for the action
    const tickets = ticketsToDelete.map((t) => ({ ticket: t, columnId: t.columnId }))

    await deleteTickets({
      projectId,
      tickets,
      queryClient,
      onComplete: () => {
        setPendingDelete([])
        setShowDeleteConfirm(false)
      },
    })
  }

  const contextChild = useMemo(
    () =>
      cloneElement(
        children as React.ReactElement<{ onContextMenu?: (e: React.MouseEvent) => void }>,
        { onContextMenu: handleContextMenu },
      ),
    [children, handleContextMenu],
  )

  const openSubmenu =
    (id: 'priority' | 'assign' | 'send' | 'points' | 'sprint' | 'resolution' | 'type' | 'move') =>
    (e: React.MouseEvent) => {
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
      setSubmenu({
        id,
        anchor: { x: rect.right, y: rect.top, height: rect.height, left: rect.left },
      })
      // Reset inline custom points input when switching submenus
      if (id !== 'points') {
        setShowCustomPoints(false)
        setCustomPointsValue('')
      }
    }

  const closeSubmenu = () => setSubmenu(null)

  // Handle backdrop click: close menu without propagating to elements behind
  const handleBackdropMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setOpen(false)
  }, [])

  // Render portal content only after mount to avoid hydration mismatch
  let portalContent: ReactNode = null
  if (isMounted && open) {
    portalContent = createPortal(
      // Stop click propagation so React's synthetic event bubbling through the portal
      // doesn't reach parent click handlers (e.g. backlog table's click-to-deselect)
      <div onClick={(e) => e.stopPropagation()}>
        {/* Invisible backdrop to block clicks on elements behind the menu */}
        <div
          className="fixed inset-0 z-[199]"
          onMouseDown={handleBackdropMouseDown}
          role="presentation"
        />
        <div
          ref={menuRef}
          className="z-[200] min-w-[220px] rounded-md border border-zinc-800 bg-zinc-900 shadow-lg"
          style={{ position: 'fixed', left: adjustedCoords.x, top: adjustedCoords.y }}
        >
          <div className="py-1 text-sm text-zinc-200 relative">
            <div className="px-3 pb-1 pt-2 text-xs uppercase text-zinc-500">
              {multi ? `Modify ${selectedIds.length} Tasks` : 'Modify Task'}
            </div>
            <MenuButton
              icon={<UserIcon className="h-4 w-4" />}
              label="Assign"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('assign')}
            />
            <MenuButton
              icon={<UserCheck className="h-4 w-4" />}
              label="Priority"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('priority')}
            />
            <MenuButton
              icon={<Shapes className="h-4 w-4" />}
              label="Type"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('type')}
            />
            <MenuButton
              icon={<Hash className="h-4 w-4" />}
              label="Points"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('points')}
            />
            <MenuButton
              icon={<Send className="h-4 w-4" />}
              label="Status"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('send')}
            />
            <MenuButton
              icon={<CheckCircle2 className="h-4 w-4" />}
              label="Resolution"
              trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
              onMouseEnter={openSubmenu('resolution')}
            />

            <MenuSection title="Sprint">
              {/* Show Remove from Sprint if any selected ticket is in a sprint */}
              {selectedIds.some((id: string) => {
                const t = columns
                  .flatMap((c: ColumnWithTickets) => c.tickets)
                  .find((t: TicketWithRelations) => t.id === id)
                return t?.sprintId
              }) && (
                <MenuButton
                  icon={<CalendarMinus className="h-4 w-4" />}
                  label="Remove from Sprint"
                  onMouseEnter={closeSubmenu}
                  onClick={doRemoveFromSprint}
                />
              )}
              {/* Show Add to Sprint if available sprints exist */}
              {availableSprints.length > 0 &&
                (availableSprints.length === 1 ? (
                  <MenuButton
                    icon={<CalendarPlus className="h-4 w-4" />}
                    label={`Add to ${availableSprints[0].name}`}
                    onMouseEnter={closeSubmenu}
                    onClick={() => doAddToSprint(availableSprints[0])}
                  />
                ) : (
                  <MenuButton
                    icon={<CalendarPlus className="h-4 w-4" />}
                    label="Add to Sprint"
                    trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
                    onMouseEnter={openSubmenu('sprint')}
                  />
                ))}
              {/* Show Create Sprint only when no active sprint exists */}
              {!hasActiveSprint && (
                <MenuButton
                  icon={<Plus className="h-4 w-4" />}
                  label="Create Sprint"
                  onMouseEnter={closeSubmenu}
                  onClick={doCreateSprint}
                />
              )}
            </MenuSection>

            <MenuSection title="Position">
              <MenuButton
                icon={<ArrowUpToLine className="h-4 w-4" />}
                label="Move"
                trailing={<ChevronRight className="h-4 w-4 text-zinc-500" />}
                onMouseEnter={openSubmenu('move')}
              />
            </MenuSection>

            <MenuSection title="Operations">
              {!multi && ticket.type !== 'subtask' && (
                <MenuButton
                  icon={<Plus className="h-4 w-4" />}
                  label="Add Subtask"
                  onMouseEnter={closeSubmenu}
                  onClick={() => {
                    uiStore.openCreateTicketWithData({
                      type: 'subtask',
                      parentId: ticket.id,
                    })
                    setOpen(false)
                    setSubmenu(null)
                  }}
                />
              )}
              <MenuButton
                icon={<Link2 className="h-4 w-4" />}
                label="Link ticket..."
                onMouseEnter={closeSubmenu}
                onClick={() => {
                  setShowLinkDialog(true)
                  setOpen(false)
                  setSubmenu(null)
                }}
              />
              <MenuButton
                icon={<ClipboardCopy className="h-4 w-4" />}
                label="Copy"
                shortcut="Ctrl/Cmd + C"
                onMouseEnter={closeSubmenu}
                onClick={doCopy}
              />
              <MenuButton
                icon={<ClipboardPaste className="h-4 w-4" />}
                label="Paste"
                shortcut="Ctrl/Cmd + V"
                onMouseEnter={closeSubmenu}
                onClick={doPaste}
              />
              {!multi && (
                <MenuButton
                  icon={<FolderOpen className="h-4 w-4" />}
                  label="Move to Project"
                  onMouseEnter={closeSubmenu}
                  onClick={() => {
                    setShowMoveToProject(true)
                    setOpen(false)
                    setSubmenu(null)
                  }}
                />
              )}
              <MenuButton
                icon={<Trash2 className="h-4 w-4" />}
                label="Delete"
                shortcut="Del"
                destructive
                onMouseEnter={closeSubmenu}
                onClick={doDelete}
              />
            </MenuSection>

            {submenu && (
              <div
                ref={submenuRef}
                className="fixed z-[201] min-w-[200px] rounded-md border border-zinc-800 bg-zinc-900 shadow-lg"
                style={{
                  left: adjustedSubmenuCoords?.x ?? submenu.anchor.x + 2,
                  top: adjustedSubmenuCoords?.y ?? submenu.anchor.y,
                }}
              >
                <div className="py-1 text-sm text-zinc-200">
                  {submenu.id === 'priority' &&
                    (['critical', 'highest', 'high', 'medium', 'low', 'lowest'] as const).map(
                      (p) => (
                        <button
                          key={p}
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doPriority(p)}
                        >
                          <PriorityBadge priority={p} size="sm" />
                          {ticket.priority === p && !multi && (
                            <Check className="size-4 text-zinc-400 ml-auto" />
                          )}
                        </button>
                      ),
                    )}

                  {submenu.id === 'type' &&
                    ISSUE_TYPES.map((t) => {
                      const cfg = typeMenuConfig[t]
                      const TypeIcon = cfg.icon
                      return (
                        <button
                          key={t}
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doType(t)}
                        >
                          <TypeIcon className={`h-4 w-4 ${cfg.color}`} />
                          <span>{cfg.label}</span>
                          {ticket.type === t && !multi && (
                            <Check className="size-4 text-zinc-400 ml-auto" />
                          )}
                        </button>
                      )
                    })}

                  {submenu.id === 'assign' && (
                    <>
                      {currentUser && (
                        <>
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                            onClick={() => doAssign(currentUser.id)}
                          >
                            <Avatar className="h-5 w-5">
                              <AvatarFallback
                                className="text-[10px] text-white font-medium"
                                style={{
                                  backgroundColor:
                                    currentUser.avatarColor || getAvatarColor(currentUser.id),
                                }}
                              >
                                {getInitials(currentUser.name)}
                              </AvatarFallback>
                            </Avatar>
                            <span>Assign to me</span>
                            {ticket.assigneeId === currentUser.id && !multi && (
                              <Check className="size-4 text-zinc-400 ml-auto" />
                            )}
                          </button>
                          <div className="my-1 border-t border-zinc-800" />
                        </>
                      )}
                      {sortedMembers
                        .filter((m) => !currentUser || m.id !== currentUser.id)
                        .map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                            onClick={() => doAssign(m.id)}
                          >
                            <Avatar className="h-5 w-5">
                              {m.avatar && <AvatarImage src={m.avatar} />}
                              <AvatarFallback
                                className="text-[10px] text-white font-medium"
                                style={{ backgroundColor: m.avatarColor || getAvatarColor(m.id) }}
                              >
                                {getInitials(m.name)}
                              </AvatarFallback>
                            </Avatar>
                            <span>{m.name}</span>
                            {ticket.assigneeId === m.id && !multi && (
                              <Check className="size-4 text-zinc-400 ml-auto" />
                            )}
                          </button>
                        ))}
                      <div className="my-1 border-t border-zinc-800" />
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                        onClick={() => doAssign(null)}
                      >
                        <Avatar className="h-5 w-5">
                          <AvatarFallback className="text-[10px] text-zinc-400 border border-dashed border-zinc-700 bg-transparent">
                            <UserIcon className="h-3 w-3 text-zinc-500" />
                          </AvatarFallback>
                        </Avatar>
                        <span>Unassign</span>
                      </button>
                    </>
                  )}

                  {submenu.id === 'send' &&
                    columns.map((col) => {
                      const { icon: StatusIcon, color } = getStatusIcon(col.name)
                      return (
                        <button
                          key={col.id}
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doSendTo(col.id)}
                        >
                          <StatusIcon className={`h-4 w-4 ${color}`} />
                          <span>{col.name}</span>
                          {ticket.columnId === col.id && !multi && (
                            <Check className="size-4 text-zinc-400 ml-auto" />
                          )}
                        </button>
                      )
                    })}

                  {submenu.id === 'resolution' &&
                    (() => {
                      return (
                        <>
                          {RESOLUTIONS.map((r) => {
                            const config = resolutionConfig[r]
                            const Icon = config.icon
                            return (
                              <button
                                key={r}
                                type="button"
                                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                                onClick={() => doResolution(r)}
                              >
                                <Icon className="h-4 w-4" style={{ color: config.color }} />
                                <span>{r}</span>
                                {ticket.resolution === r && !multi && (
                                  <Check className="size-4 text-zinc-400 ml-auto" />
                                )}
                              </button>
                            )
                          })}
                        </>
                      )
                    })()}

                  {submenu.id === 'points' && (
                    <>
                      <div className="px-3 py-2">
                        <div className="flex items-center gap-1.5 mb-2">
                          <Hash className="h-3.5 w-3.5 text-green-400" />
                          <span className="text-xs text-zinc-500 font-medium uppercase tracking-wider">
                            Story Points
                          </span>
                        </div>
                        <div
                          className={`grid gap-1.5 ${storyPointScaleType === 'fibonacci' ? 'grid-cols-3' : 'grid-cols-5'}`}
                        >
                          {storyPointValues.map((p) => {
                            const isSelected = ticket.storyPoints === p && !multi
                            return (
                              <button
                                key={p}
                                type="button"
                                className={`flex items-center justify-center py-1.5 rounded text-sm font-medium tabular-nums transition-colors ${
                                  isSelected
                                    ? 'bg-green-500/20 text-green-300 ring-1 ring-green-500/40'
                                    : 'bg-zinc-800/60 text-zinc-300 hover:bg-zinc-700/80 hover:text-zinc-100'
                                }`}
                                onClick={() => doPoints(p)}
                              >
                                {p}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                      {!multi && (
                        <>
                          <div className="my-1 border-t border-zinc-800" />
                          {showCustomPoints ? (
                            <div className="flex items-center gap-2 px-3 py-1.5">
                              <Pencil className="h-4 w-4 text-amber-400 shrink-0" />
                              <input
                                ref={customPointsInputRef}
                                type="text"
                                inputMode="numeric"
                                placeholder="Points"
                                value={customPointsValue}
                                onChange={(e) => {
                                  const raw = e.target.value.replace(/[^0-9]/g, '')
                                  if (raw === '') {
                                    setCustomPointsValue('')
                                  } else {
                                    const clamped = Math.min(
                                      99,
                                      Math.max(0, Number.parseInt(raw, 10)),
                                    )
                                    setCustomPointsValue(String(clamped))
                                  }
                                }}
                                onKeyDown={(e) => {
                                  e.stopPropagation()
                                  if (e.key === 'Enter') {
                                    const val = Number.parseInt(customPointsValue, 10)
                                    if (!Number.isNaN(val)) {
                                      doPoints(Math.min(99, Math.max(0, val)))
                                    }
                                    setShowCustomPoints(false)
                                    setCustomPointsValue('')
                                  } else if (e.key === 'ArrowUp') {
                                    e.preventDefault()
                                    const current = Number.parseInt(customPointsValue, 10)
                                    setCustomPointsValue(
                                      String(
                                        Math.min(99, (Number.isNaN(current) ? -1 : current) + 1),
                                      ),
                                    )
                                  } else if (e.key === 'ArrowDown') {
                                    e.preventDefault()
                                    const current = Number.parseInt(customPointsValue, 10)
                                    setCustomPointsValue(
                                      String(
                                        Math.max(0, (Number.isNaN(current) ? 1 : current) - 1),
                                      ),
                                    )
                                  } else if (e.key === 'Escape') {
                                    setShowCustomPoints(false)
                                    setCustomPointsValue('')
                                  }
                                }}
                                onBlur={() => {
                                  const val = Number.parseInt(customPointsValue, 10)
                                  if (!Number.isNaN(val)) {
                                    doPoints(Math.min(99, Math.max(0, val)))
                                  }
                                  setShowCustomPoints(false)
                                  setCustomPointsValue('')
                                }}
                                className="w-20 rounded bg-zinc-800 border border-zinc-600 px-2 py-1 text-sm text-zinc-100 outline-none focus:border-green-500 focus:ring-1 focus:ring-green-500/40"
                              />
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                              onClick={() => {
                                setShowCustomPoints(true)
                                setCustomPointsValue(
                                  ticket.storyPoints != null ? String(ticket.storyPoints) : '',
                                )
                                // Focus the input after it renders
                                requestAnimationFrame(() => {
                                  customPointsInputRef.current?.focus()
                                  customPointsInputRef.current?.select()
                                })
                              }}
                            >
                              <Pencil className="h-4 w-4 text-amber-400" />
                              <span>Custom...</span>
                            </button>
                          )}
                        </>
                      )}
                      <div className="my-1 border-t border-zinc-800" />
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                        onClick={() => doPoints(null)}
                      >
                        <Hash className="h-4 w-4 text-zinc-500" />
                        <span className="text-zinc-400">Clear points</span>
                      </button>
                    </>
                  )}

                  {submenu.id === 'sprint' && (
                    <>
                      {availableSprints.map((sprint) => (
                        <button
                          key={sprint.id}
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doAddToSprint(sprint)}
                        >
                          <CalendarPlus className="h-4 w-4 text-blue-400" />
                          <span>{sprint.name}</span>
                          {ticket.sprintId === sprint.id && !multi ? (
                            <Check className="size-4 text-zinc-400 ml-auto" />
                          ) : (
                            sprint.status === 'active' && (
                              <span className="ml-auto text-[10px] text-emerald-400 uppercase">
                                Active
                              </span>
                            )
                          )}
                        </button>
                      ))}
                      {!hasActiveSprint && (
                        <>
                          <div className="my-1 border-t border-zinc-800" />
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                            onClick={doCreateSprint}
                          >
                            <Plus className="h-4 w-4 text-zinc-400" />
                            <span className="text-zinc-400">Create new sprint...</span>
                          </button>
                        </>
                      )}
                    </>
                  )}

                  {submenu.id === 'move' &&
                    view === 'board' &&
                    (() => {
                      // The heading names the list Top and Bottom act on: the
                      // column, or each card's own column for a selection
                      // that spans columns
                      const selectedColumns = columnsOfTickets(columns, selectedIds)
                      const col =
                        selectedColumns.length === 1
                          ? selectedColumns[0]
                          : selectedColumns.length === 0
                            ? columns.find((c: ColumnWithTickets) => c.id === ticket.columnId)
                            : null
                      const { icon: ColIcon, color: colColor } = getColumnIcon(
                        col?.icon,
                        col?.name,
                        col?.color,
                      )
                      const isHex = colColor.startsWith('#')
                      return (
                        <>
                          <div className="flex items-center gap-1.5 px-3 py-1 text-xs uppercase text-zinc-500">
                            {col ? (
                              <ColIcon
                                className={`h-3 w-3 ${isHex ? '' : colColor}`}
                                style={isHex ? { color: colColor } : undefined}
                              />
                            ) : (
                              <Layers className="h-3 w-3" />
                            )}
                            {col ? col.name : 'Own column'}
                          </div>
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                            onClick={() => doSendToColumnEdge('top')}
                          >
                            <ArrowUpToLine className="h-4 w-4" />
                            <span>Top</span>
                          </button>
                          <button
                            type="button"
                            className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                            onClick={() => doSendToColumnEdge('bottom')}
                          >
                            <ArrowDownToLine className="h-4 w-4" />
                            <span>Bottom</span>
                          </button>
                        </>
                      )
                    })()}

                  {submenu.id === 'move' &&
                    view === 'list' &&
                    moveSections.map((section, index) => (
                      // Each heading names a section; Top and Bottom send
                      // every selected row to that section
                      <div key={section.sprintId ?? 'backlog'}>
                        {index > 0 && <div className="my-1 border-t border-zinc-800" />}
                        <div className="flex items-center gap-1.5 px-3 py-1 text-xs uppercase text-zinc-500">
                          {section.sprintId === null ? (
                            <List className="h-3 w-3" />
                          ) : (
                            <Target
                              className={`h-3 w-3 ${section.status === 'active' ? 'text-green-500' : 'text-blue-500'}`}
                            />
                          )}
                          {section.name}
                        </div>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doSendToSectionEdge(section, 'top')}
                        >
                          <ArrowUpToLine className="h-4 w-4" />
                          <span>Top</span>
                        </button>
                        <button
                          type="button"
                          className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800"
                          onClick={() => doSendToSectionEdge(section, 'bottom')}
                        >
                          <ArrowDownToLine className="h-4 w-4" />
                          <span>Bottom</span>
                        </button>
                      </div>
                    ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>,
      document.body,
    )
  }

  return (
    <>
      {contextChild}
      {portalContent}
      {isMounted && (
        <ConfirmDialog
          open={showDeleteConfirm}
          onOpenChange={(open) => {
            if (!open) setPendingDelete([])
            setShowDeleteConfirm(open)
          }}
          title={`Delete ${pendingDelete.length === 1 ? 'ticket' : `${pendingDelete.length} tickets`}?`}
          description={
            pendingDelete.length === 1 ? (
              <>
                Are you sure you want to delete{' '}
                <span className="font-semibold text-zinc-300">{pendingDelete[0]?.title}</span>?
              </>
            ) : (
              <>
                Are you sure you want to delete these {pendingDelete.length} tickets? This action
                can be undone with Ctrl+Z.
              </>
            )
          }
          confirmLabel="Delete"
          actionVariant="destructive"
          onConfirm={confirmDeleteNow}
        />
      )}
      {isMounted && (
        <MoveToProjectDialog
          open={showMoveToProject}
          onOpenChange={setShowMoveToProject}
          ticket={ticket}
          projectKey={project?.key || ''}
          projectId={projectId}
        />
      )}
      {isMounted && (
        <LinkTicketDialog
          open={showLinkDialog}
          onOpenChange={setShowLinkDialog}
          {...(multi ? { tickets: selectedTicketsForLink } : { ticket, existingLinks })}
          projectKey={project?.key ?? ''}
          projectId={projectId}
        />
      )}
    </>
  )
}

interface MenuButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: React.ReactNode
  label: string
  trailing?: React.ReactNode
  shortcut?: string
  destructive?: boolean
}

function MenuButton({
  icon,
  label,
  trailing,
  shortcut,
  destructive,
  className,
  ...rest
}: MenuButtonProps) {
  return (
    <button
      className={cn(
        'flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-800',
        destructive && 'text-red-400 hover:bg-red-900/20',
        className,
      )}
      {...rest}
    >
      {icon && <span className={destructive ? 'text-red-400' : 'text-zinc-400'}>{icon}</span>}
      <span className={cn('flex-1', destructive && 'text-red-400')}>{label}</span>
      {shortcut && (
        <span className={cn('text-[10px] text-zinc-500 ml-3', destructive && 'text-red-400/70')}>
          {shortcut}
        </span>
      )}
      {trailing && <span className="text-zinc-500">{trailing}</span>}
    </button>
  )
}

interface MenuSectionProps {
  title: string
  children: React.ReactNode
}

function MenuSection({ title, children }: MenuSectionProps) {
  return (
    <>
      <div className="my-1 border-t border-zinc-800" />
      <div className="px-3 py-1 text-xs uppercase text-zinc-500">{title}</div>
      {children}
    </>
  )
}
