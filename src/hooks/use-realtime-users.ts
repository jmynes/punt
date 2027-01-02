'use client'

import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { useSession } from 'next-auth/react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { brandingKeys } from '@/hooks/queries/use-branding'
import { emailVerificationKeys } from '@/hooks/queries/use-email-verification'
import { availableUserKeys, memberKeys } from '@/hooks/queries/use-members'
import { projectKeys } from '@/hooks/queries/use-projects'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { invalidateQueriesShowingUser } from '@/hooks/queries/user-references'
import { permissionKeys } from '@/hooks/use-permissions'
import { getTabId } from '@/hooks/use-realtime'
import { withBasePath } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import type {
  AgentEvent,
  BrandingEvent,
  MemberEvent,
  RoleEvent,
  SettingsEvent,
  UserEvent,
} from '@/lib/events'
import {
  handleUnauthorizedResponse,
  signOutIfSessionRejected,
  signOutToLogin,
} from '@/lib/session-expiry'
import { showToast } from '@/lib/toast'
import { useProjectsStore } from '@/stores/projects-store'

// Reconnection config
const INITIAL_RECONNECT_DELAY = 1000
const MAX_RECONNECT_DELAY = 30000
const RECONNECT_BACKOFF_MULTIPLIER = 2

const USERS_EVENTS_PATH = '/api/users/events'

// Prefix of every permissionKeys.myPermissions(projectId) query
const ALL_PERMISSIONS_KEY = ['permissions'] as const

export type RealtimeStatus = 'connecting' | 'connected' | 'disconnected' | 'error'

interface ConnectedEvent {
  type: 'connected'
  listenerId: string
}

type SSEEvent =
  UserEvent | BrandingEvent | SettingsEvent | MemberEvent | RoleEvent | AgentEvent | ConnectedEvent

/** A user as the admin pages cache it: the fields a user event can change. */
interface AdminUserRow {
  id: string
  isSystemAdmin?: boolean
  isActive?: boolean
  name?: string
  avatar?: string | null
  avatarColor?: string | null
  totpEnabled?: boolean
}

/**
 * Refetch what the current user may do in a project. Views key that query by
 * project id or, before the project list has loaded, by project key.
 */
function invalidateMyPermissions(queryClient: QueryClient, projectId: string) {
  queryClient.invalidateQueries({ queryKey: permissionKeys.myPermissions(projectId) })
  const project = useProjectsStore.getState().getProject(projectId)
  if (project) {
    queryClient.invalidateQueries({ queryKey: permissionKeys.myPermissions(project.key) })
  }
}

/**
 * Hook for real-time user profile synchronization via Server-Sent Events
 *
 * Connects to the SSE endpoint for user events and updates the session
 * when profile changes are received from other tabs/browsers.
 *
 * In demo mode, returns 'connected' without establishing a real connection.
 *
 * @param enabled - Whether to enable the connection (default: true)
 * @returns Connection status for optional UI feedback
 */
export function useRealtimeUsers(enabled = true): RealtimeStatus {
  const isDemo = isDemoMode()
  const effectiveEnabled = enabled && !isDemo

  const queryClient = useQueryClient()
  const { data: session, update: updateSession } = useSession()
  const tabId = getTabId()

  // The handlers below read the session through this ref. next-auth returns a
  // new `update` function (and session object) whenever it refetches the
  // session, on mount and on window focus; as dependencies of `connect` they
  // closed the stream and opened it again each time.
  const sessionRef = useRef({ currentUserId: session?.user?.id, updateSession })
  sessionRef.current = { currentUserId: session?.user?.id, updateSession }

  const [status, setStatus] = useState<RealtimeStatus>(isDemo ? 'connected' : 'disconnected')
  const eventSourceRef = useRef<EventSource | null>(null)
  const reconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reconnectDelayRef = useRef(INITIAL_RECONNECT_DELAY)
  const mountedRef = useRef(true)
  // Track if we should stop reconnecting (e.g., on 401)
  const shouldStopRef = useRef(false)

  // Stable cleanup function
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

  // Connect function - only depends on stable refs and cleanup
  const connect = useCallback(() => {
    if (!mountedRef.current || shouldStopRef.current) return

    cleanup()
    setStatus('connecting')

    const eventSource = new EventSource(withBasePath(USERS_EVENTS_PATH))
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

        // Role events: what a role grants (or where it ranks) decides what its
        // members may do. Refetch the current user's own permissions in that
        // project, on whatever page this tab is (the sidebar shows the project's
        // settings links everywhere). This also runs for the tab that made the
        // change: nothing else updates the editor's own permissions, and the
        // role list itself is handled by the project stream (useRealtime).
        if (
          data.type === 'role.created' ||
          data.type === 'role.updated' ||
          data.type === 'role.deleted' ||
          data.type === 'role.reordered'
        ) {
          invalidateMyPermissions(queryClient, data.projectId)
          return
        }

        // What is shown with a user wherever they appear: name and avatar
        const profileChanged =
          data.type === 'user.updated' &&
          (data.changes?.name !== undefined ||
            data.changes?.avatar !== undefined ||
            data.changes?.avatarColor !== undefined)

        // Member lists, assignee pickers, tickets, comments and activity embed
        // a copy of the user: refetch the queries that show this one, and only
        // those. This also runs for the tab that made the change: saving a
        // profile refreshes that tab's session, not the lists it has cached.
        if (data.type === 'user.updated' && profileChanged) {
          invalidateQueriesShowingUser(queryClient, data.userId)
        }

        // Skip events from this tab (already handled optimistically)
        if (data.tabId && data.tabId === tabId) return

        const { currentUserId, updateSession } = sessionRef.current

        // Handle user profile updates
        if (data.type === 'user.updated') {
          const isOwn = currentUserId === data.userId
          // The current user's own system admin flag changed. The session carries
          // it (admin navigation, useIsSystemAdmin), so the session is refreshed.
          const ownAdminFlagChanged = isOwn && data.changes?.isSystemAdmin !== undefined

          // The session holds the current user's own name and avatar (changed
          // in another tab or by an admin). Somebody else's are not in it.
          if ((isOwn && profileChanged) || ownAdminFlagChanged) {
            updateSession()
          }

          // No `changes`: the current user's email address was changed or
          // verified. The session holds the address, the banner asks for the
          // verification.
          if (isOwn && !data.changes) {
            updateSession()
            queryClient.invalidateQueries({ queryKey: emailVerificationKeys.status })
          }

          // A promotion also adds the user to every project, and each project's
          // permissions answer includes the flag: refetch the project list and
          // the user's permissions in every project.
          if (ownAdminFlagChanged) {
            queryClient.invalidateQueries({ queryKey: projectKeys.all })
            queryClient.invalidateQueries({ queryKey: ALL_PERMISSIONS_KEY })
          }

          // Notify MCP tab of key changes via DOM event
          if (data.changes?.mcpKeyUpdated) {
            window.dispatchEvent(new CustomEvent('punt:mcp-key-updated'))
          }

          // The current user's session was rejected server-side (password reset by
          // an admin, or the account was disabled): leave for the login page now
          // instead of sitting on a UI whose every API call answers 401.
          if (
            currentUserId === data.userId &&
            (data.changes?.sessionInvalidated || data.changes?.isActive === false)
          ) {
            // Two-factor authentication was switched on or off (or reset by an
            // admin). That signs out the user's sessions except the one that
            // made the change, which this tab may share with the tab that did
            // it: ask the server, and leave only if this session is rejected.
            const mayHaveBeenKept =
              data.changes?.totpEnabled !== undefined && data.changes?.isActive !== false
            if (!mayHaveBeenKept) {
              signOutToLogin()
              return
            }
            signOutIfSessionRejected()
          }

          // Update the admin users list cache directly instead of refetching
          // Don't use exact: true since the query key has filter parameters
          const changes = data.changes
          if (changes) {
            const patched = <T extends AdminUserRow>(user: T): T => ({
              ...user,
              ...(changes.isSystemAdmin !== undefined && { isSystemAdmin: changes.isSystemAdmin }),
              ...(changes.isActive !== undefined && { isActive: changes.isActive }),
              ...(changes.name !== undefined && { name: changes.name }),
              ...(changes.avatar !== undefined && { avatar: changes.avatar }),
              ...(changes.avatarColor !== undefined && { avatarColor: changes.avatarColor }),
              ...(changes.totpEnabled !== undefined && { totpEnabled: changes.totpEnabled }),
            })

            queryClient.setQueriesData<AdminUserRow[]>(
              { queryKey: ['admin', 'users'] },
              (oldData) => {
                if (!oldData || !Array.isArray(oldData)) return oldData
                return oldData.map((user) => (user.id === data.userId ? patched(user) : user))
              },
            )

            // Update individual user profile cache
            queryClient.setQueryData<AdminUserRow>(['admin', 'users', data.userId], (oldData) =>
              oldData ? patched(oldData) : oldData,
            )
          }
        }

        // Handle branding updates
        if (data.type === 'branding.updated') {
          // Invalidate branding query to fetch new branding settings
          queryClient.invalidateQueries({ queryKey: brandingKeys.all })
        }

        // Handle settings updates
        if (data.type === 'settings.roles.updated') {
          // Invalidate role permissions query to fetch new settings
          queryClient.invalidateQueries({ queryKey: ['admin', 'settings', 'roles'] })
        }

        // Handle member events (added, removed, role or overrides updated)
        if (
          data.type === 'member.added' ||
          data.type === 'member.removed' ||
          data.type === 'member.role.updated' ||
          data.type === 'member.overrides.updated'
        ) {
          // Invalidate the user details query if viewing that user's profile
          queryClient.invalidateQueries({ queryKey: ['admin', 'users', data.targetUserId] })

          // Invalidate project members and available users caches
          queryClient.invalidateQueries({ queryKey: memberKeys.byProject(data.projectId) })
          queryClient.invalidateQueries({ queryKey: availableUserKeys.byProject(data.projectId) })
          // Also invalidate roles to update member counts
          queryClient.invalidateQueries({ queryKey: ['roles', 'project', data.projectId] })

          // The change is about the current user: what they may do in the project
          // (and whether they can see it at all) is different now, so refetch their
          // own permissions and project list. Project pages redirect home once
          // their project is gone from the list, as they do when it is deleted.
          if (data.targetUserId === currentUserId) {
            const project = useProjectsStore.getState().getProject(data.projectId)
            invalidateMyPermissions(queryClient, data.projectId)
            // Overrides only change permissions; the rest changes the project
            // list too (membership, or the role shown with each project)
            if (data.type !== 'member.overrides.updated') {
              queryClient.invalidateQueries({ queryKey: projectKeys.all })
            }

            // Tell a removed member why they are leaving the page. A deleted project
            // takes its memberships with it; that is not a removal.
            if (data.type === 'member.removed' && !data.projectDeleted) {
              showToast.info(
                project
                  ? `You were removed from ${project.name}`
                  : 'You were removed from a project',
              )
            }
          }
        }

        // Handle agent events (name updated)
        if (data.type === 'agent.updated') {
          // Invalidate all ticket queries to refresh agent name in ticket views
          queryClient.invalidateQueries({ queryKey: ticketKeys.all })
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

      // EventSource does not expose status codes, so a dropped stream may be a 401
      // (session rejected while the tab was idle). Let the session-expiry handler
      // check; it signs out only if the session is really gone.
      handleUnauthorizedResponse(USERS_EVENTS_PATH)

      // Schedule reconnection with exponential backoff
      const delay = reconnectDelayRef.current
      reconnectDelayRef.current = Math.min(
        delay * RECONNECT_BACKOFF_MULTIPLIER,
        MAX_RECONNECT_DELAY,
      )

      reconnectTimeoutRef.current = setTimeout(() => {
        if (mountedRef.current && !shouldStopRef.current) {
          connect()
        }
      }, delay)
    }
  }, [tabId, queryClient, cleanup])

  // Effect to manage connection lifecycle
  useEffect(() => {
    mountedRef.current = true
    shouldStopRef.current = false

    if (effectiveEnabled) {
      connect()
    } else {
      cleanup()
      setStatus('disconnected')
    }

    return () => {
      mountedRef.current = false
      cleanup()
      setStatus('disconnected')
    }
  }, [effectiveEnabled, connect, cleanup])

  return status
}
