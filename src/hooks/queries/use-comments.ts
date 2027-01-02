'use client'

import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import type { UserSummary } from '@/lib/data-provider'
import type { DeletedUserSummary } from '@/lib/deleted-user-label'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { areServerIds } from '@/lib/temp-id'
import { showToast } from '@/lib/toast'

export interface CommentInfo {
  id: string
  content: string
  createdAt: string
  updatedAt: string
  isSystemGenerated: boolean
  source: string | null
  /** Set when the author's agent wrote this comment through an MCP API key. */
  agent?: { id: string | null; name: string } | null
  ticketId: string
  /** Null once the author's account was deleted: see `deletedAuthor`. */
  authorId: string | null
  author: UserSummary | null
  /** The author, by name, when their account was deleted. Null for everybody else. */
  deletedAuthor?: DeletedUserSummary | null
}

export const commentKeys = {
  all: ['comments'] as const,
  forTicket: (projectId: string, ticketId: string) => ['comments', projectId, ticketId] as const,
}

/**
 * Fetch the comments of one ticket again, if they are on screen. Found by the
 * ticket alone: the ticket drawer names the project by its key, an event by
 * its id.
 */
export function invalidateTicketComments(queryClient: QueryClient, ticketId: string) {
  return queryClient.invalidateQueries({
    queryKey: commentKeys.all,
    predicate: ({ queryKey }) => queryKey[2] === ticketId,
  })
}

/**
 * Fetch comments for a ticket
 */
export function useTicketComments(projectId: string, ticketId: string) {
  return useQuery<CommentInfo[]>({
    queryKey: commentKeys.forTicket(projectId, ticketId),
    queryFn: async () => {
      if (isDemoMode()) {
        return demoStorage.getComments(projectId, ticketId).map((c) => ({
          ...c,
          createdAt: c.createdAt.toISOString(),
          updatedAt: c.updatedAt.toISOString(),
          isSystemGenerated: false,
          source: null,
        })) as unknown as CommentInfo[]
      }
      const res = await apiFetch(`/api/projects/${projectId}/tickets/${ticketId}/comments`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch comments')
      }
      return res.json()
    },
    // Not while either id is an optimistic placeholder (see @/lib/temp-id)
    enabled: areServerIds(projectId, ticketId),
  })
}

/**
 * Add a comment to a ticket
 */
export function useAddComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      projectId,
      ticketId,
      content,
    }: {
      projectId: string
      ticketId: string
      ticketKey: string
      content: string
    }) => {
      if (isDemoMode()) {
        const comment = demoStorage.createComment(projectId, ticketId, { content })
        return {
          ...comment,
          createdAt: comment.createdAt.toISOString(),
          updatedAt: comment.updatedAt.toISOString(),
          isSystemGenerated: false,
          source: null,
        } as CommentInfo
      }
      const res = await apiFetch(`/api/projects/${projectId}/tickets/${ticketId}/comments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tab-Id': getTabId(),
        },
        body: JSON.stringify({ content }),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to add comment')
      }
      return res.json() as Promise<CommentInfo>
    },
    onSuccess: (newComment, { projectId, ticketId, ticketKey }) => {
      // Optimistically add the comment to the cache
      queryClient.setQueryData<CommentInfo[]>(commentKeys.forTicket(projectId, ticketId), (old) =>
        old ? [...old, newComment] : [newComment],
      )
      // Invalidate tickets query to update comment count
      queryClient.invalidateQueries({
        queryKey: ticketKeys.byProject(projectId),
      })
      showToast.success(`Comment added to ${ticketKey}`)
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

/**
 * Update a comment
 */
export function useUpdateComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      projectId,
      ticketId,
      commentId,
      content,
    }: {
      projectId: string
      ticketId: string
      ticketKey: string
      commentId: string
      content: string
    }) => {
      if (isDemoMode()) {
        const updated = demoStorage.updateComment(projectId, ticketId, commentId, { content })
        if (!updated) return {} as CommentInfo
        return {
          ...updated,
          createdAt: updated.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
          isSystemGenerated: false,
          source: null,
        } as CommentInfo
      }
      const res = await apiFetch(
        `/api/projects/${projectId}/tickets/${ticketId}/comments/${commentId}`,
        {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Tab-Id': getTabId(),
          },
          body: JSON.stringify({ content }),
        },
      )
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to update comment')
      }
      return res.json() as Promise<CommentInfo>
    },
    onMutate: async ({ projectId, ticketId, commentId, content }) => {
      await queryClient.cancelQueries({
        queryKey: commentKeys.forTicket(projectId, ticketId),
      })

      const previousComments = queryClient.getQueryData<CommentInfo[]>(
        commentKeys.forTicket(projectId, ticketId),
      )

      // Optimistically update the comment
      if (previousComments) {
        queryClient.setQueryData<CommentInfo[]>(
          commentKeys.forTicket(projectId, ticketId),
          previousComments.map((c) =>
            c.id === commentId ? { ...c, content, updatedAt: new Date().toISOString() } : c,
          ),
        )
      }

      return { previousComments }
    },
    onSuccess: (_, { ticketKey }) => {
      showToast.success(`Comment updated on ${ticketKey}`)
    },
    onError: (err, { projectId, ticketId }, context) => {
      if (context?.previousComments) {
        queryClient.setQueryData(
          commentKeys.forTicket(projectId, ticketId),
          context.previousComments,
        )
      }
      showToast.error(err.message)
    },
    onSettled: (_, __, { projectId, ticketId }) => {
      queryClient.invalidateQueries({
        queryKey: commentKeys.forTicket(projectId, ticketId),
      })
    },
  })
}

/**
 * Delete a comment
 */
export function useDeleteComment() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      projectId,
      ticketId,
      commentId,
    }: {
      projectId: string
      ticketId: string
      ticketKey: string
      commentId: string
    }) => {
      if (isDemoMode()) {
        demoStorage.deleteComment(projectId, ticketId, commentId)
        return {}
      }
      const res = await apiFetch(
        `/api/projects/${projectId}/tickets/${ticketId}/comments/${commentId}`,
        {
          method: 'DELETE',
          headers: { 'X-Tab-Id': getTabId() },
        },
      )
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to delete comment')
      }
      return res.json()
    },
    onMutate: async ({ projectId, ticketId, commentId }) => {
      await queryClient.cancelQueries({
        queryKey: commentKeys.forTicket(projectId, ticketId),
      })

      const previousComments = queryClient.getQueryData<CommentInfo[]>(
        commentKeys.forTicket(projectId, ticketId),
      )

      // Optimistically remove the comment
      if (previousComments) {
        queryClient.setQueryData<CommentInfo[]>(
          commentKeys.forTicket(projectId, ticketId),
          previousComments.filter((c) => c.id !== commentId),
        )
      }

      return { previousComments }
    },
    onSuccess: (_, { ticketKey }) => {
      showToast.success(`Comment deleted from ${ticketKey}`)
    },
    onError: (err, { projectId, ticketId }, context) => {
      if (context?.previousComments) {
        queryClient.setQueryData(
          commentKeys.forTicket(projectId, ticketId),
          context.previousComments,
        )
      }
      showToast.error(err.message)
    },
    onSettled: (_, __, { projectId, ticketId }) => {
      queryClient.invalidateQueries({
        queryKey: commentKeys.forTicket(projectId, ticketId),
      })
      // Invalidate tickets query to update comment count
      queryClient.invalidateQueries({
        queryKey: ticketKeys.byProject(projectId),
      })
    },
  })
}
