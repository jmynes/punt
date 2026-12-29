'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { areServerIds } from '@/lib/temp-id'
import { showToast } from '@/lib/toast'
import type { AttachmentInfo } from '@/types'

export const attachmentKeys = {
  all: ['attachments'] as const,
  forTicket: (projectId: string, ticketId: string) => ['attachments', projectId, ticketId] as const,
}

export interface UploadConfig {
  allowedTypes: string[]
  maxSizes: {
    image: number
    video: number
    document: number
  }
  maxAttachmentsPerTicket: number
}

/**
 * Fetch upload configuration
 */
export function useUploadConfig() {
  return useQuery<UploadConfig>({
    queryKey: ['upload-config'],
    queryFn: async () => {
      const res = await apiFetch('/api/upload')
      if (!res.ok) {
        throw new HttpError(res.status, 'Failed to fetch upload config')
      }
      return res.json()
    },
    staleTime: 1000 * 60 * 5, // 5 minutes
  })
}

/**
 * Fetch attachments for a ticket
 *
 * Demo mode has no server: a demo ticket carries its attachments itself
 * (`ticket.attachments`), so there is nothing to fetch and no request is made.
 */
export function useTicketAttachments(projectId: string, ticketId: string) {
  return useQuery<AttachmentInfo[]>({
    queryKey: attachmentKeys.forTicket(projectId, ticketId),
    queryFn: async () => {
      if (isDemoMode()) return []
      const res = await apiFetch(`/api/projects/${projectId}/tickets/${ticketId}/attachments`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch attachments')
      }
      return res.json()
    },
    // Not while either id is an optimistic placeholder (see @/lib/temp-id)
    enabled: areServerIds(projectId, ticketId),
  })
}

/**
 * A file to attach, as POST /api/upload answered. Only `filename` identifies
 * it to the server, which reads the size and type from the stored file; the
 * rest is what demo mode shows, having no server.
 */
export interface AddAttachmentParams {
  filename: string
  originalName: string
  mimeType: string
  size: number
  url: string
}

/**
 * Add attachments to a ticket. (Removing one, and undoing that, is in
 * `@/lib/actions/attachment-undo`: a removal leaves an undo entry.)
 */
export function useAddAttachments() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      projectId,
      ticketId,
      attachments,
    }: {
      projectId: string
      ticketId: string
      attachments: AddAttachmentParams[]
    }) => {
      if (isDemoMode()) {
        // Can't store actual files in localStorage; return mock attachments with metadata
        return attachments.map((a) => ({
          id: `demo-attachment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          filename: a.originalName,
          mimeType: a.mimeType,
          size: a.size,
          url: a.url,
          createdAt: new Date(),
        })) as AttachmentInfo[]
      }
      const res = await apiFetch(`/api/projects/${projectId}/tickets/${ticketId}/attachments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tab-Id': getTabId(),
        },
        body: JSON.stringify({ attachments }),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to add attachments')
      }
      return res.json() as Promise<AttachmentInfo[]>
    },
    onSuccess: (_, { projectId, ticketId }) => {
      queryClient.invalidateQueries({
        queryKey: attachmentKeys.forTicket(projectId, ticketId),
      })
      // Also invalidate tickets query to update attachment count on board/backlog
      queryClient.invalidateQueries({
        queryKey: ticketKeys.byProject(projectId),
      })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}
