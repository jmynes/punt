'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { getTabId } from '@/hooks/use-realtime'
import { keepActivityTokens } from '@/lib/actions/activity-tokens'
import { rollbackEdits } from '@/lib/actions/rollback'
import { applyServerCoupling, correctEditEntry, shownCoupling } from '@/lib/actions/server-coupling'
import { placesForEdits } from '@/lib/actions/ticket-edits'
import { apiFetch } from '@/lib/base-path'
import {
  getDataProvider,
  type TicketCreateNote,
  type TicketFileInput,
  type TicketRestoreNote,
} from '@/lib/data-provider'
import { isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { areServerIds, isTempId } from '@/lib/temp-id'
import { effectiveTicketChanges } from '@/lib/ticket-coupling'
import { toCreateTicketInput, toUpdateTicketInput } from '@/lib/ticket-mutations'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type {
  Column,
  ColumnWithTickets,
  SprintHistoryEntry,
  TicketFormData,
  TicketWithRelations,
  UploadedFileInfo,
} from '@/types'

export const ticketKeys = {
  all: ['tickets'] as const,
  byProject: (projectId: string) => ['tickets', 'project', projectId] as const,
  detail: (projectId: string, ticketId: string) =>
    ['tickets', 'project', projectId, ticketId] as const,
  search: (projectId: string, query: string) => ['tickets', 'search', projectId, query] as const,
  sprintHistory: (projectId: string, ticketId: string) =>
    ['tickets', 'sprintHistory', projectId, ticketId] as const,
}

export const columnKeys = {
  all: ['columns'] as const,
  byProject: (projectId: string) => ['columns', 'project', projectId] as const,
}

/**
 * Fetch columns for a project (creates defaults if none exist)
 */
export function useColumnsByProject(projectId: string, options?: { enabled?: boolean }) {
  const query = useQuery<Column[]>({
    queryKey: columnKeys.byProject(projectId),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      // getColumnsWithTickets returns ColumnWithTickets[], but API returns just columns
      // Extract column data without tickets for this hook
      const columnsWithTickets = await provider.getColumnsWithTickets(projectId)
      return columnsWithTickets.map(({ id, name, icon, color, order, projectId }) => ({
        id,
        name,
        icon: icon ?? null,
        color: color ?? null,
        order,
        projectId,
      }))
    },
    staleTime: 1000 * 60 * 5, // 5 minutes - columns change rarely
    enabled: options?.enabled ?? true,
  })

  // Sync columns to board store when data changes
  useEffect(() => {
    if (query.data) syncColumnsToBoard(projectId, query.data)
  }, [query.data, projectId])

  return query
}

/** Put fetched columns on the board, each with the tickets the board shows in it. */
export function syncColumnsToBoard(projectId: string, columns: Column[]): void {
  const board = useBoardStore.getState()
  const ticketsByColumn = new Map(
    board.getColumns(projectId).map((column) => [column.id, column.tickets]),
  )
  const columnsWithTickets: ColumnWithTickets[] = columns.map((column) => ({
    ...column,
    tickets: ticketsByColumn.get(column.id) ?? [],
  }))
  board.setColumns(projectId, columnsWithTickets)
}

/**
 * Fetch all tickets for a project and sync with board store
 */
export function useTicketsByProject(projectId: string, options?: { enabled?: boolean }) {
  const { syncTicketsFromAPI } = useBoardStore()

  const query = useQuery<TicketWithRelations[]>({
    queryKey: ticketKeys.byProject(projectId),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.getTickets(projectId)
    },
    staleTime: 1000 * 60, // 1 minute
    enabled: options?.enabled ?? true,
  })

  // Sync tickets to board store when data changes
  useEffect(() => {
    if (query.data) {
      syncTicketsFromAPI(projectId, query.data)
    }
  }, [query.data, projectId, syncTicketsFromAPI])

  return query
}

/** The uploads of a ticket form as the create request names them. */
export function filesToAttach(
  uploads:
    | ReadonlyArray<Pick<UploadedFileInfo, 'filename' | 'originalName' | 'url' | 'mimetype'>>
    | undefined,
): TicketFileInput[] {
  return (uploads ?? []).map(({ filename, originalName, url, mimetype }) => ({
    filename,
    originalName,
    url,
    mimeType: mimetype,
  }))
}

interface CreateTicketMutationInput {
  projectId: string
  columnId: string
  data: Partial<TicketFormData> & { title: string }
  tempTicket: TicketWithRelations
}

/**
 * Create a new ticket
 */
export function useCreateTicket() {
  const queryClient = useQueryClient()
  const { addTicket, removeTicket } = useBoardStore()

  return useMutation({
    mutationFn: async ({ projectId, columnId, data }: CreateTicketMutationInput) => {
      const provider = getDataProvider(getTabId())
      const input = toCreateTicketInput(columnId, data)
      // The files chosen in the dialog are uploads already: the server
      // attaches them in the transaction that creates the ticket, so the
      // ticket exists with its files or not at all
      const attachments = filesToAttach(data.attachments)
      return provider.createTicket(
        projectId,
        attachments.length > 0 ? { ...input, attachments } : input,
      )
    },
    onMutate: async ({ projectId, columnId, tempTicket }) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: ticketKeys.byProject(projectId) })

      // Snapshot previous tickets
      const previousTickets = queryClient.getQueryData<TicketWithRelations[]>(
        ticketKeys.byProject(projectId),
      )

      // Optimistic add with temp ticket
      addTicket(projectId, columnId, tempTicket)

      return { previousTickets, tempTicket }
    },
    onError: (err, { projectId }, context) => {
      // Rollback on error
      if (context?.tempTicket) {
        removeTicket(projectId, context.tempTicket.id)
      }
      showToast.error(err.message)
    },
    onSuccess: (newTicket, { projectId }, context) => {
      // Replace temp ticket with real one from server
      if (context?.tempTicket) {
        removeTicket(projectId, context.tempTicket.id)
        addTicket(projectId, newTicket.columnId, newTicket)
      }
    },
    onSettled: (_data, _error, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
  })
}

interface UpdateTicketMutationInput {
  projectId: string
  ticketId: string
  /** The fields the user changed, and nothing else: this is what is sent */
  updates: Partial<TicketWithRelations>
  /** The ticket as this tab showed it before the edit */
  previousTicket: TicketWithRelations
  /** The undo entry registered for the edit (`recordTicketEdit`): dropped if the edit fails */
  undoEntry?: UndoEntry
}

/**
 * Update a ticket.
 *
 * The request carries the user's change alone. Resolution and status are
 * coupled by the server, for the ticket as it is stored: this tab may not have
 * seen yet that somebody else moved or resolved it, and sending the column or
 * resolution it shows would move the ticket back (PUNT-466). The board shows
 * the coupled change at once, as this tab expects it (`effectiveTicketChanges`),
 * and then takes over what the server decided (`applyServerCoupling`).
 */
export function useUpdateTicket() {
  const queryClient = useQueryClient()
  const { updateTicket: updateTicketInStore } = useBoardStore()

  return useMutation({
    mutationFn: async ({ projectId, ticketId, updates }: UpdateTicketMutationInput) => {
      const provider = getDataProvider(getTabId())
      const apiUpdates = toUpdateTicketInput(updates)
      return provider.updateTicket(projectId, ticketId, apiUpdates)
    },
    onMutate: async ({ projectId, ticketId, updates, previousTicket }) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: ticketKeys.byProject(projectId) })

      // What a failure takes back: this edit, and where the ticket sat if
      // the edit moves it to another column
      const columns = useBoardStore.getState().getColumns(projectId)
      const effective = effectiveTicketChanges(previousTicket, updates, columns)
      const edit = {
        ticketId,
        before: { ...previousTicket },
        after: { ...previousTicket, ...effective },
      }
      const placesBefore = placesForEdits([edit], columns)

      // Optimistic update: the change with resolution and status coupled
      updateTicketInStore(projectId, ticketId, effective)

      return { edit, placesBefore, shown: shownCoupling(projectId, ticketId) }
    },
    onSuccess: (saved, { projectId, undoEntry }, context) => {
      // What the server made of it: the status and resolution it coupled
      applyServerCoupling(projectId, saved, context?.shown ?? null)
      // ...which the undo entry has to know too, with the token that takes
      // the history of this edit back
      correctEditEntry(projectId, undoEntry, saved)
      keepActivityTokens(undoEntry, saved)
    },
    onError: (err, { projectId, undoEntry }, context) => {
      // Take this edit back, and only it: whatever else changed on the board
      // while the request was on its way stays (rollback.ts)
      if (context) rollbackEdits(projectId, [context.edit], context.placesBefore)
      // It did not happen: there is nothing to undo
      if (undoEntry) useUndoStore.getState().discardEntry(undoEntry)
      showToast.error(err.message)
    },
    onSettled: (_data, _error, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
  })
}

interface DeleteTicketMutationInput {
  projectId: string
  ticketId: string
  columnId: string
  deletedTicket: TicketWithRelations
}

/**
 * Delete a ticket
 */
export function useDeleteTicket() {
  const queryClient = useQueryClient()
  const { removeTicket, addTicket } = useBoardStore()

  return useMutation({
    mutationFn: async ({ projectId, ticketId }: DeleteTicketMutationInput) => {
      const provider = getDataProvider(getTabId())
      await provider.deleteTicket(projectId, ticketId)
      return { success: true }
    },
    onMutate: async ({ projectId, ticketId, deletedTicket, columnId }) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: ticketKeys.byProject(projectId) })

      // Optimistic delete
      removeTicket(projectId, ticketId)

      return { deletedTicket, columnId }
    },
    onError: (err, { projectId }, context) => {
      // Rollback on error
      if (context?.deletedTicket && context?.columnId) {
        addTicket(projectId, context.columnId, context.deletedTicket)
      }
      showToast.error(err.message)
    },
    onSettled: (_data, _error, { projectId }) => {
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
  })
}

// ============================================================================
// Imperative API helpers (for use outside of React hooks, e.g., paste/undo/redo)
// ============================================================================

/**
 * Create a ticket via API (imperative, for paste operations)
 * Returns the created ticket with server-assigned ID and number
 */
export async function createTicketAPI(
  projectId: string,
  columnId: string,
  ticketData: Partial<TicketWithRelations> & { title: string },
): Promise<TicketWithRelations> {
  const provider = getDataProvider(getTabId())
  const input = toCreateTicketInput(columnId, ticketData)
  return provider.createTicket(projectId, input)
}

/**
 * Delete a ticket via API (imperative, for delete and undo/redo operations).
 *
 * @returns the undo token of the delete: what `restoreTicketsAPI` needs to
 *          bring the ticket back. Null when the delete cannot be undone.
 */
export async function deleteTicketAPI(projectId: string, ticketId: string): Promise<string | null> {
  // A placeholder id is not on the server. Callers wait for the create that is
  // in flight (`settlePendingCreates`) and delete the saved ticket instead.
  if (isTempId(ticketId)) {
    console.warn('Skipping API delete for temp ticket ID:', ticketId)
    return null
  }

  const provider = getDataProvider(getTabId())
  const receipt = await provider.deleteTicket(projectId, ticketId)
  return receipt.undoToken
}

/**
 * Update a ticket via API (imperative, for undo/redo operations)
 */
export async function updateTicketAPI(
  projectId: string,
  ticketId: string,
  updates: Partial<TicketWithRelations>,
  /** Where the ticket goes: the ticket to land directly above or below */
  position: { beforeTicketId?: string; afterTicketId?: string } = {},
  /**
   * Undo: the activity tokens of the change this request takes back, so that
   * its history goes with it (src/lib/actions/activity-tokens.ts)
   */
  activityUndoTokens?: string[],
): Promise<TicketWithRelations> {
  // Skip API call for temp IDs (pasted tickets not yet synced)
  if (ticketId.startsWith('ticket-')) {
    console.warn('Skipping API update for temp ticket ID:', ticketId)
    // Return the updates as-is for temp tickets
    return { id: ticketId, ...updates } as TicketWithRelations
  }

  const provider = getDataProvider(getTabId())
  const apiUpdates = {
    ...toUpdateTicketInput(updates),
    ...position,
    ...(activityUndoTokens && activityUndoTokens.length > 0 && { activityUndoTokens }),
  }
  return provider.updateTicket(projectId, ticketId, apiUpdates)
}

/** One ticket of `batchCreateTicketsAPI`. */
export interface BatchCreateTicket {
  /** The id the ticket is shown under while the request is in flight */
  tempId: string
  columnId: string
  ticketData: Partial<TicketWithRelations> & { title: string }
}

/** The tickets created by `batchCreateTicketsAPI`. */
export interface BatchCreateResult {
  /** The saved ticket for each temp id, for replacing the optimistic tickets */
  tickets: Map<string, TicketWithRelations>
  /** What a ticket was created without: an assignee or watchers who left the project */
  notes: TicketCreateNote[]
}

/**
 * Create copies of tickets with one request (paste). All of them are saved,
 * numbered in the order given, or none is: on failure this throws and nothing
 * was created.
 *
 * A copy names the people of the original. Someone who is no longer a member
 * of the project is left off the copy rather than failing the paste; `notes`
 * says which tickets lost whom.
 */
export async function batchCreateTicketsAPI(
  projectId: string,
  tickets: BatchCreateTicket[],
): Promise<BatchCreateResult> {
  if (tickets.length === 0) return { tickets: new Map(), notes: [] }

  const provider = getDataProvider(getTabId())
  const inputs = tickets.map(({ columnId, ticketData }) =>
    toCreateTicketInput(columnId, ticketData),
  )
  const created = await provider.createTickets(projectId, inputs, { dropFormerMembers: true })

  return {
    tickets: new Map(tickets.map(({ tempId }, index) => [tempId, created.tickets[index]])),
    notes: created.notes,
  }
}

/** Deleted tickets brought back by `restoreTicketsAPI`. */
export interface RestoredTicketsResult {
  /** The restored tickets by id */
  tickets: Map<string, TicketWithRelations>
  /** What was left out of a ticket because it no longer exists (a deleted label, ...) */
  notes: TicketRestoreNote[]
  /** The ids of tickets an earlier request with the same token had already restored */
  alreadyRestored: string[]
}

/**
 * Undo the deletion of tickets with one request (undo of a delete, redo of a
 * paste or create), given the undo tokens their deletes answered with. Each
 * ticket comes back exactly as it was, under its own id and number. All of
 * them are restored or none is: on failure this throws `TicketBatchError`.
 *
 * Safe to send again when the answer was lost (a timeout): a ticket the first
 * request restored is answered as it is now and listed in `alreadyRestored`.
 */
export async function restoreTicketsAPI(
  projectId: string,
  undoTokens: string[],
): Promise<RestoredTicketsResult> {
  if (undoTokens.length === 0) return { tickets: new Map(), notes: [], alreadyRestored: [] }

  const provider = getDataProvider(getTabId())
  const restored = await provider.restoreTickets(projectId, undoTokens)
  return {
    tickets: new Map(restored.tickets.map((ticket) => [ticket.id, ticket])),
    notes: restored.notes,
    alreadyRestored: restored.alreadyRestored,
  }
}

/** The outcome of `batchDeleteTicketsAPI`. */
export interface BatchDeleteResult {
  succeeded: string[]
  failed: string[]
  /** The undo token of each delete that succeeded, by ticket id (null: cannot be undone) */
  undoTokens: Map<string, string | null>
  /** What each failed delete threw, by ticket id: its status says whether to try again */
  errors: Map<string, unknown>
}

/**
 * Batch delete tickets via API (delete, undo of a paste, redo of a delete).
 * Never rejects: tickets that could not be deleted are listed in `failed`.
 */
export async function batchDeleteTicketsAPI(
  projectId: string,
  ticketIds: string[],
): Promise<BatchDeleteResult> {
  const succeeded: string[] = []
  const failed: string[] = []
  const undoTokens = new Map<string, string | null>()
  const errors = new Map<string, unknown>()

  // Delete in parallel
  const settled = await Promise.allSettled(
    ticketIds.map((ticketId) => deleteTicketAPI(projectId, ticketId)),
  )

  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]
    if (result.status === 'fulfilled') {
      succeeded.push(ticketIds[i])
      undoTokens.set(ticketIds[i], result.value)
    } else {
      failed.push(ticketIds[i])
      errors.set(ticketIds[i], result.reason)
      console.error(`Failed to delete ticket ${ticketIds[i]}:`, result.reason)
    }
  }

  return { succeeded, failed, undoTokens, errors }
}

// ============================================================================
// Sprint queries
// ============================================================================

export const sprintKeys = {
  all: ['sprints'] as const,
  byProject: (projectId: string) => ['sprints', 'project', projectId] as const,
}

/**
 * Fetch all sprints for a project
 */
export function useProjectSprints(projectId: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: sprintKeys.byProject(projectId),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.getSprints(projectId)
    },
    staleTime: 1000 * 60 * 5, // 5 minutes - sprints change rarely
    enabled: options?.enabled ?? true,
  })
}

// ============================================================================
// Label queries
// ============================================================================

export const labelKeys = {
  all: ['labels'] as const,
  byProject: (projectId: string) => ['labels', 'project', projectId] as const,
}

/**
 * Fetch all labels for a project
 */
export function useProjectLabels(projectId: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: labelKeys.byProject(projectId),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.getLabels(projectId)
    },
    staleTime: 1000 * 60 * 5, // 5 minutes - labels change rarely
    enabled: options?.enabled ?? true,
  })
}

interface CreateLabelMutationInput {
  projectId: string
  name: string
  color?: string
}

/**
 * Create a new label for a project
 * Returns existing label if one with the same name (case-insensitive) exists
 */
export function useCreateLabel() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ projectId, name, color }: CreateLabelMutationInput) => {
      const provider = getDataProvider(getTabId())
      return provider.createLabel(projectId, { name, color })
    },
    onSuccess: (_data, { projectId }) => {
      // Invalidate labels query to refetch with new label
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

interface DeleteLabelMutationInput {
  projectId: string
  labelId: string
}

/**
 * Delete a label from a project
 * Removes the label from all tickets that use it
 */
export function useDeleteLabel() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ projectId, labelId }: DeleteLabelMutationInput) => {
      const provider = getDataProvider(getTabId())
      await provider.deleteLabel(projectId, labelId)
      return { success: true }
    },
    onSuccess: (_data, { projectId }) => {
      // Invalidate labels query to refetch without deleted label
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
      // Also invalidate tickets as they may have had this label
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

interface UpdateLabelMutationInput {
  projectId: string
  labelId: string
  color: string
}

/**
 * Update a label's color
 */
export function useUpdateLabel() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ projectId, labelId, color }: UpdateLabelMutationInput) => {
      const provider = getDataProvider(getTabId())
      return provider.updateLabel(projectId, labelId, { color })
    },
    onSuccess: (_data, { projectId }) => {
      // Invalidate labels query to refetch with updated label
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
      // Also invalidate tickets as they display label colors
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

// ============================================================================
// Ticket search
// ============================================================================

/**
 * Search tickets within a project.
 * Only runs when query is non-empty (use with debounced input).
 */
export function useTicketSearch(projectId: string, query: string) {
  return useQuery<TicketWithRelations[]>({
    queryKey: ticketKeys.search(projectId, query),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.searchTickets(projectId, { query, limit: 20 })
    },
    enabled: !!projectId && query.trim().length > 0,
    staleTime: 1000 * 30, // 30 seconds
    placeholderData: (prev) => prev, // Keep previous results while loading
  })
}

// ============================================================================
// Sprint history
// ============================================================================

/**
 * Fetch sprint history for a ticket (on-demand, for ticket drawer).
 * Returns chronological list of sprint entries the ticket has been through.
 */
export function useTicketSprintHistory(projectId: string, ticketId: string | undefined) {
  return useQuery<SprintHistoryEntry[]>({
    queryKey: ticketKeys.sprintHistory(projectId, ticketId ?? ''),
    queryFn: async () => {
      // Demo mode has no database-backed sprint history, so there is nothing to fetch.
      if (isDemoMode()) return []
      const res = await apiFetch(`/api/projects/${projectId}/tickets/${ticketId}/sprint-history`)
      if (!res.ok) {
        throw new HttpError(res.status, 'Failed to fetch sprint history')
      }
      return res.json()
    },
    // Not while either id is an optimistic placeholder (see @/lib/temp-id)
    enabled: areServerIds(projectId, ticketId),
    staleTime: 1000 * 60 * 5, // 5 minutes - history changes rarely
  })
}

// ============================================================================
// Move to another project
// ============================================================================

/**
 * Move a ticket to another project. Both boards are refetched: the ticket
 * arrives on one, and subtasks it leaves behind on the other lose their
 * parent. The caller takes the ticket off the board it is on.
 *
 * @param projectKey - Key (or id) of the project the ticket is in
 */
export function useMoveTicketToProject(projectKey: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ ticketId, targetProjectId }: { ticketId: string; targetProjectId: string }) =>
      getDataProvider(getTabId()).moveTicketToProject(projectKey, ticketId, targetProjectId),
    onSuccess: ({ sourceProjectId, targetProjectId }) => {
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(sourceProjectId) })
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(targetProjectId) })
    },
  })
}
