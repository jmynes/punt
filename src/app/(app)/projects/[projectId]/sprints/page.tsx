'use client'

import { Loader2, Settings2, Target } from 'lucide-react'
import { useParams } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { BacklogFilters, ColumnConfig } from '@/components/backlog'
import { SprintBacklogView, SprintHeader } from '@/components/sprints'
import { TicketDetailDrawer } from '@/components/tickets'
import { Button } from '@/components/ui/button'
import { useProjectSprints } from '@/hooks/queries/use-sprints'
import { useColumnsByProject, useTicketsByProject } from '@/hooks/queries/use-tickets'
import { useProjectPageRedirect } from '@/hooks/use-project-page-redirect'
import { useRealtime } from '@/hooks/use-realtime'
import { useSprintCompletion } from '@/hooks/use-sprint-completion'
import { getProjectViewTabs, useTabCycleShortcut } from '@/hooks/use-tab-cycle-shortcut'
import { useTicketUrlSync } from '@/hooks/use-ticket-url-sync'
import { filterTickets } from '@/lib/filter-tickets'
import { evaluateQuery } from '@/lib/query-evaluator'
import { parse, QueryParseError } from '@/lib/query-parser'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useUIStore } from '@/stores/ui-store'

export default function SprintPlanningPage() {
  const params = useParams()
  const projectKey = params.projectId as string // URL now uses project key
  const { getProjectByKey, isLoading: projectsLoading } = useProjectsStore()
  const project = getProjectByKey(projectKey)
  const projectId = project?.id || projectKey // Use ID if found, fallback to key for API calls

  const { getColumns, _hasHydrated } = useBoardStore()
  const { setActiveProjectId, activeTicketId, setActiveTicketId } = useUIStore()
  const { clearSelection } = useSelectionStore()

  // Tab cycling keyboard shortcut (Ctrl+Shift+Arrow)
  useTabCycleShortcut({ tabs: getProjectViewTabs(projectKey) })

  // Fetch columns from API
  const { isLoading: columnsLoading, isSuccess: columnsLoaded } = useColumnsByProject(projectId, {
    enabled: _hasHydrated,
  })

  // Fetch tickets from API (only after columns are loaded)
  const ticketsQuery = useTicketsByProject(projectId, {
    enabled: _hasHydrated && columnsLoaded,
  })
  const { isLoading: ticketsLoading } = ticketsQuery

  // Connect to real-time updates (after initial load)
  useRealtime(projectId, _hasHydrated && columnsLoaded && !ticketsLoading)

  // Get columns for this project
  const columns = getColumns(projectId)

  // URL ↔ drawer sync for shareable ticket links
  const { hasTicketParam } = useTicketUrlSync(projectKey, ticketsQuery)

  // Clear selection when entering this page
  // (unless URL has a ticket param that should open the drawer)
  useEffect(() => {
    clearSelection()
    if (!hasTicketParam()) {
      setActiveTicketId(null)
    }
  }, [clearSelection, setActiveTicketId, hasTicketParam])

  // Track which projects have been initialized to prevent re-running
  const initializedProjectsRef = useRef<Set<string>>(new Set())

  // Set active project after hydration
  useEffect(() => {
    if (!_hasHydrated) return
    if (initializedProjectsRef.current.has(projectId)) {
      setActiveProjectId(projectId)
      return
    }
    initializedProjectsRef.current.add(projectId)
    setActiveProjectId(projectId)
  }, [_hasHydrated, projectId, setActiveProjectId])

  // Get all tickets from columns (flattened for sprint view)
  const allTickets = useMemo(() => columns.flatMap((col) => col.tickets), [columns])

  // Apply backlog filters for SprintHeader filtered stats
  const {
    filterByType,
    filterByPriority,
    filterByStatus,
    filterByResolution,
    filterByAssignee,
    filterByLabels,
    filterBySprint,
    filterByPoints,
    filterByDueDate,
    filterByAttachments,
    searchQuery,
    setSearchQuery,
    showSubtasks,
    queryMode,
    queryText,
    setQueryText,
    setQueryMode,
    setColumnConfigOpen,
  } = useBacklogStore()

  // Clear search state based on searchPersistence preference
  const searchPersistence = useSettingsStore((s) => s.searchPersistence)
  useEffect(() => {
    const { searchProjectId } = useBacklogStore.getState()
    const projectChanged = searchProjectId !== null && searchProjectId !== projectId

    if (searchPersistence === 'never') {
      setSearchQuery('')
      setQueryText('')
      setQueryMode(false)
    } else if (searchPersistence === 'within-project' && projectChanged) {
      setSearchQuery('')
      setQueryText('')
      setQueryMode(false)
    }
    // 'always': never clear

    useBacklogStore.getState().setSearchProjectId(projectId)
  }, [projectId, searchPersistence, setSearchQuery, setQueryText, setQueryMode])

  // Fetch sprints for autocomplete
  const { data: projectSprints } = useProjectSprints(projectId)

  // Debounce query text to prevent per-keystroke evaluation
  const [debouncedQueryText, setDebouncedQueryText] = useState(queryText)
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQueryText(queryText), 150)
    return () => clearTimeout(timer)
  }, [queryText])

  // Extract dynamic values for query autocomplete
  const dynamicValues = useMemo(() => {
    const statusNames = columns.map((c) => c.name)
    const userSet = new Set<string>()
    const labelSet = new Set<string>()

    for (const ticket of allTickets) {
      if (ticket.assignee?.name) userSet.add(ticket.assignee.name)
      if (ticket.creator?.name) userSet.add(ticket.creator.name)
      for (const label of ticket.labels) {
        labelSet.add(label.name)
      }
    }

    const sprintNames = projectSprints?.map((s) => s.name).sort() ?? []

    return {
      statusNames,
      assigneeNames: Array.from(userSet).sort(),
      sprintNames,
      labelNames: Array.from(labelSet).sort(),
    }
  }, [allTickets, columns, projectSprints])

  // Compute filtered tickets and query error together
  const { filteredTickets, queryError } = useMemo(() => {
    // PQL query mode
    if (queryMode && debouncedQueryText.trim()) {
      try {
        const ast = parse(debouncedQueryText)
        return {
          filteredTickets: evaluateQuery(ast, allTickets, columns, projectKey),
          queryError: null,
        }
      } catch (err) {
        const errorMessage = err instanceof QueryParseError ? err.message : 'Invalid query'
        return { filteredTickets: allTickets, queryError: errorMessage }
      }
    }

    // Standard filter mode
    return {
      filteredTickets: filterTickets(allTickets, {
        searchQuery,
        projectKey,
        filterByType,
        filterByPriority,
        filterByStatus,
        filterByResolution,
        filterByAssignee,
        filterByLabels,
        filterBySprint,
        filterByPoints,
        filterByDueDate,
        filterByAttachments,
        showSubtasks,
      }),
      queryError: null,
    }
  }, [
    queryMode,
    debouncedQueryText,
    allTickets,
    columns,
    projectKey,
    searchQuery,
    filterByType,
    filterByPriority,
    filterByStatus,
    filterByResolution,
    filterByAssignee,
    filterByLabels,
    filterBySprint,
    filterByPoints,
    filterByDueDate,
    filterByAttachments,
    showSubtasks,
  ])

  // Find the selected ticket
  const selectedTicket = useMemo(
    () => allTickets.find((t) => t.id === activeTicketId) || null,
    [activeTicketId, allTickets],
  )

  // Sprint completion detection (handles expired sprint prompts)
  useSprintCompletion({
    projectId,
    tickets: allTickets,
    columns,
  })

  // Follow the project to its new key when it is renamed; leave for the
  // dashboard when it is gone or never existed
  useProjectPageRedirect(project, 'sprints')

  // Show nothing while redirecting
  if (!projectsLoading && !project) {
    return null
  }

  // Wait for store hydration
  if (!_hasHydrated) {
    return (
      <div className="flex h-full flex-col items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-blue-500" />
        <p className="mt-4 text-sm text-zinc-500">Loading sprint planning...</p>
      </div>
    )
  }

  // Show loading state
  if (columnsLoading || ticketsLoading) {
    return (
      <div className="flex h-full flex-col items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-blue-500" />
        <p className="mt-4 text-sm text-zinc-500">
          {columnsLoading ? 'Loading sprints...' : 'Loading tickets...'}
        </p>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      {/* Page header */}
      <div className="flex-shrink-0 flex flex-col gap-4 border-b border-zinc-800 px-4 py-4 lg:px-6">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500/20 to-purple-500/20 border border-blue-500/20">
            <Target className="h-5 w-5 text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-zinc-100">
              {project?.key || projectKey} Sprint Planning
            </h1>
            <p className="text-sm text-zinc-500">
              Plan your sprints and organize work across iterations
            </p>
          </div>
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex-shrink-0 border-b border-zinc-800 px-4 py-3 lg:px-6">
        <div className="flex items-center justify-between gap-4">
          <BacklogFilters
            projectId={projectId}
            statusColumns={columns}
            dynamicValues={dynamicValues}
            queryError={queryError}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => setColumnConfigOpen(true)}
            className="shrink-0"
          >
            <Settings2 className="mr-2 h-4 w-4" />
            Columns
          </Button>
        </div>
      </div>

      {/* Scrollable content area */}
      <div className="flex-1 overflow-y-auto min-h-0">
        <div className="p-4 lg:p-6 space-y-4">
          {/* Active sprint header with progress */}
          <SprintHeader
            projectId={projectId}
            tickets={allTickets}
            columns={columns}
            filteredTickets={filteredTickets}
          />

          {/* Sprint backlog view */}
          <SprintBacklogView
            projectId={projectId}
            projectKey={projectKey}
            tickets={allTickets}
            filteredTickets={filteredTickets}
            showHeader={false}
          />
        </div>
      </div>

      {/* Column config sheet */}
      <ColumnConfig />

      {/* Ticket detail drawer */}
      <TicketDetailDrawer
        ticket={selectedTicket}
        projectKey={projectKey}
        onClose={() => setActiveTicketId(null)}
      />
    </div>
  )
}
