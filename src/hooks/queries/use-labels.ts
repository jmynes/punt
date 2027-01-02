'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { getDataProvider } from '@/lib/data-provider'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import type { LabelSummary } from '@/types'

// Label with ticket count for management views
export interface LabelWithCount extends LabelSummary {
  _count?: {
    tickets: number
  }
}

// Ticket summary for label usage preview
export interface LabelTicketSummary {
  id: string
  key: string
  title: string
}

// Query keys for labels
export const labelKeys = {
  all: ['labels'] as const,
  byProject: (projectId: string) => ['labels', 'project', projectId] as const,
  byProjectWithCounts: (projectId: string) =>
    ['labels', 'project', projectId, 'with-counts'] as const,
  ticketsByLabel: (projectId: string, labelId: string) =>
    ['labels', 'project', projectId, 'label', labelId, 'tickets'] as const,
}

/**
 * Fetch all labels for a project
 */
export function useProjectLabels(projectId: string) {
  return useQuery<LabelSummary[]>({
    queryKey: labelKeys.byProject(projectId),
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.getLabels(projectId)
    },
    enabled: !!projectId,
    staleTime: 1000 * 60, // 1 minute
  })
}

/**
 * Fetch all labels for a project with ticket counts.
 * Used in the labels management page.
 */
export function useProjectLabelsWithCounts(projectId: string) {
  return useQuery<LabelWithCount[]>({
    queryKey: labelKeys.byProjectWithCounts(projectId),
    queryFn: async () => {
      // Demo mode: compute ticket counts from demo storage
      if (isDemoMode()) {
        const provider = getDataProvider()
        const labels = await provider.getLabels(projectId)
        const tickets = demoStorage.getTickets(projectId)

        return labels.map((label) => ({
          ...label,
          _count: {
            tickets: tickets.filter((t) => t.labels.some((l) => l.id === label.id)).length,
          },
        }))
      }

      const tabId = getTabId()
      const res = await apiFetch(`/api/projects/${projectId}/labels?include_count=true`, {
        headers: {
          'X-Tab-Id': tabId,
        },
      })
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch labels')
      }
      return res.json()
    },
    enabled: !!projectId,
    staleTime: 1000 * 60, // 1 minute
  })
}

/**
 * Create a new label
 */
export function useCreateLabel(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: { name: string; color?: string }) => {
      const provider = getDataProvider(getTabId())
      return provider.createLabel(projectId, data)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
      queryClient.invalidateQueries({ queryKey: labelKeys.byProjectWithCounts(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

/**
 * Update a label
 */
export function useUpdateLabel(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      labelId,
      ...data
    }: {
      labelId: string
      name?: string
      color?: string
    }) => {
      const provider = getDataProvider(getTabId())
      return provider.updateLabel(projectId, labelId, data)
    },
    onSuccess: () => {
      showToast.success('Label updated')
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
      queryClient.invalidateQueries({ queryKey: labelKeys.byProjectWithCounts(projectId) })
      // Tickets embed their labels, and this tab skips the event of its own change
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

/**
 * Delete a label
 */
export function useDeleteLabel(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (labelId: string) => {
      const provider = getDataProvider(getTabId())
      await provider.deleteLabel(projectId, labelId)
      return { success: true }
    },
    onSuccess: () => {
      showToast.success('Label deleted')
      queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
      queryClient.invalidateQueries({ queryKey: labelKeys.byProjectWithCounts(projectId) })
      // Tickets embed their labels, and this tab skips the event of its own change
      queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

/**
 * Fetch tickets that use a specific label.
 * Used for the label deletion preview.
 */
export function useLabelTickets(projectId: string, labelId: string | null, enabled = true) {
  return useQuery<LabelTicketSummary[]>({
    queryKey: labelKeys.ticketsByLabel(projectId, labelId ?? ''),
    queryFn: async () => {
      if (!labelId) return []

      // Demo mode: find tickets with this label from demo storage
      if (isDemoMode()) {
        const tickets = demoStorage.getTickets(projectId)
        const projects = demoStorage.getProjects()
        const project = projects.find((p) => p.id === projectId)
        const projectKey = project?.key ?? ''

        return tickets
          .filter((t) => t.labels.some((l) => l.id === labelId))
          .map((t) => ({
            id: t.id,
            key: `${projectKey}-${t.number}`,
            title: t.title,
          }))
      }

      const tabId = getTabId()
      const res = await apiFetch(`/api/projects/${projectId}/labels/${labelId}`, {
        headers: {
          'X-Tab-Id': tabId,
        },
      })
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch label tickets')
      }
      return res.json()
    },
    enabled: enabled && !!projectId && !!labelId,
    staleTime: 1000 * 60, // 1 minute
  })
}
