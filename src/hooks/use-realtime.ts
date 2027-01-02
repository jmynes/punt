'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { activityKeys } from '@/hooks/queries/use-activity'
import { invalidateTicketComments } from '@/hooks/queries/use-comments'
import { roleKeys } from '@/hooks/queries/use-roles'
import { sprintKeys } from '@/hooks/queries/use-sprints'
import { columnKeys, labelKeys, ticketKeys } from '@/hooks/queries/use-tickets'
import { withBasePath } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import type { ColumnEvent, LabelEvent, RoleEvent, SprintEvent, TicketEvent } from '@/lib/events'

// Reconnection config
const INITIAL_RECONNECT_DELAY = 1000
const MAX_RECONNECT_DELAY = 30000
const RECONNECT_BACKOFF_MULTIPLIER = 2

// Generate a unique tab/connection ID that persists for this browser tab session
const TAB_ID =
  typeof window !== 'undefined' ? `${Date.now()}-${Math.random().toString(36).slice(2, 9)}` : ''

// Store the tab ID in sessionStorage so it persists across hot reloads but not across tabs
if (typeof window !== 'undefined' && !sessionStorage.getItem('punt-tab-id')) {
  sessionStorage.setItem('punt-tab-id', TAB_ID)
}

// Export the tab ID so mutations can include it
export function getTabId(): string {
  if (typeof window !== 'undefined') {
    return sessionStorage.getItem('punt-tab-id') || TAB_ID
  }
  return ''
}

export type RealtimeStatus = 'connecting' | 'connected' | 'disconnected' | 'error'

interface ConnectedEvent {
  type: 'connected'
  userId: string
}

type SSEEvent = TicketEvent | LabelEvent | RoleEvent | SprintEvent | ColumnEvent | ConnectedEvent

/**
 * Hook for real-time synchronization via Server-Sent Events
 *
 * Connects to the SSE endpoint for the given project and invalidates
 * React Query cache when ticket, label, role, sprint or column events are
 * received from other tabs or users.
 *
 * In demo mode, returns 'connected' without establishing a real connection
 * since there's no server to push events.
 *
 * @param projectId - The project to subscribe to
 * @param enabled - Whether to enable the connection (default: true)
 * @returns Connection status for optional UI feedback
 */
export function useRealtime(projectId: string, enabled = true): RealtimeStatus {
  const demoMode = isDemoMode()
  const queryClient = useQueryClient()
  const tabId = getTabId()

  const [status, setStatus] = useState<RealtimeStatus>(demoMode ? 'connected' : 'disconnected')
  const eventSourceRef = useRef<EventSource | null>(null)
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const reconnectDelayRef = useRef(INITIAL_RECONNECT_DELAY)
  const mountedRef = useRef(true)

  const cleanup = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close()
      eventSourceRef.current = null
    }
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current)
      reconnectTimeoutRef.current = null
    }
  }, [])

  const connect = useCallback(() => {
    if (!mountedRef.current) return
    if (!projectId) return

    cleanup()
    setStatus('connecting')

    const eventSource = new EventSource(withBasePath(`/api/projects/${projectId}/events`))
    eventSourceRef.current = eventSource

    eventSource.onopen = () => {
      if (!mountedRef.current) return
      // Reset reconnect delay on successful connection
      reconnectDelayRef.current = INITIAL_RECONNECT_DELAY
    }

    eventSource.onmessage = (event) => {
      if (!mountedRef.current) return

      try {
        const data: SSEEvent = JSON.parse(event.data)

        // Handle connection confirmation
        if (data.type === 'connected') {
          setStatus('connected')
          return
        }

        // Check if this event is from the same tab (optimistically handled already)
        const isSameTab = data.tabId && data.tabId === tabId

        // Invalidate React Query cache to trigger refetch based on event type
        if (data.type.startsWith('ticket.')) {
          // Skip ticket data refetch for same-tab events (optimistically updated)
          if (!isSameTab) {
            queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
            // A comment added, edited or deleted is announced as an update of
            // its ticket. Only the comments on screen are fetched again.
            if (data.type !== 'ticket.deleted' && 'ticketId' in data && data.ticketId) {
              invalidateTicketComments(queryClient, data.ticketId)
            }
          }
          // Always invalidate activity timeline - it's created server-side
          if ('ticketId' in data && data.ticketId) {
            queryClient.invalidateQueries({
              queryKey: activityKeys.forTicket(projectId, data.ticketId),
            })
          }
        } else if (data.type.startsWith('label.')) {
          if (!isSameTab) {
            queryClient.invalidateQueries({ queryKey: labelKeys.byProject(projectId) })
            // Every ticket embeds the name and colour of its labels. Only a
            // brand-new label is on no ticket yet.
            if (data.type !== 'label.created') {
              queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
            }
          }
        } else if (data.type.startsWith('role.')) {
          if (!isSameTab) {
            queryClient.invalidateQueries({ queryKey: roleKeys.byProject(projectId) })
          }
        } else if (data.type.startsWith('sprint.')) {
          if (!isSameTab) {
            queryClient.invalidateQueries({ queryKey: sprintKeys.byProject(projectId) })
            queryClient.invalidateQueries({ queryKey: sprintKeys.active(projectId) })
            // Ticket data carries sprint state too: completing or deleting a sprint
            // moves its tickets (backlog / next sprint) server-side, and every ticket
            // embeds its sprint's name and status. Only a brand-new sprint has no
            // tickets to refresh.
            if (data.type !== 'sprint.created') {
              queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
            }
          }
        } else if (data.type.startsWith('column.')) {
          if (!isSameTab) {
            queryClient.invalidateQueries({ queryKey: columnKeys.byProject(projectId) })
            // Deleting a column moves its tickets to another column server-side
            if (data.type === 'column.deleted') {
              queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
            }
          }
        }
      } catch {
        // Ignore parse errors (could be keepalive comments)
      }
    }

    eventSource.onerror = () => {
      if (!mountedRef.current) return

      eventSource.close()
      eventSourceRef.current = null
      setStatus('disconnected')

      // Schedule reconnection with exponential backoff
      const delay = reconnectDelayRef.current
      reconnectDelayRef.current = Math.min(
        delay * RECONNECT_BACKOFF_MULTIPLIER,
        MAX_RECONNECT_DELAY,
      )

      reconnectTimeoutRef.current = setTimeout(() => {
        if (mountedRef.current) {
          connect()
        }
      }, delay)
    }
  }, [projectId, tabId, queryClient, cleanup])

  useEffect(() => {
    // Demo mode: skip SSE connection, data is local only
    if (demoMode) return

    mountedRef.current = true

    if (enabled && projectId) {
      connect()
    }

    return () => {
      mountedRef.current = false
      cleanup()
      setStatus('disconnected')
    }
  }, [demoMode, enabled, projectId, connect, cleanup])

  return status
}
