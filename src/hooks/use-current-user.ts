'use client'

import { useQuery } from '@tanstack/react-query'
import { useSession } from 'next-auth/react'
import { apiFetch } from '@/lib/base-path'
import { DEMO_TEAM_SUMMARIES, DEMO_USER_SUMMARY, isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { areServerIds } from '@/lib/temp-id'
import type { UserSummary } from '@/types'

/**
 * Get the current authenticated user
 * Returns null if not authenticated
 * In demo mode, always returns the demo user
 */
export function useCurrentUser(): UserSummary | null {
  if (isDemoMode()) {
    return DEMO_USER_SUMMARY
  }

  // biome-ignore lint/correctness/useHookAtTopLevel: isDemoMode is a build-time constant; SessionProvider is not mounted in demo mode
  const { data: session, status } = useSession()

  if (status === 'loading' || !session?.user) {
    return null
  }

  return {
    id: session.user.id,
    username: session.user.username || '',
    name: session.user.name || 'Unknown',
    email: session.user.email || '',
    avatar: session.user.avatar || null,
    avatarColor: session.user.avatarColor || null,
    isSystemAdmin: session.user.isSystemAdmin ?? false,
  }
}

/**
 * Check if the current user is authenticated
 * In demo mode, always returns authenticated
 */
export function useIsAuthenticated(): { isAuthenticated: boolean; isLoading: boolean } {
  if (isDemoMode()) {
    return { isAuthenticated: true, isLoading: false }
  }

  // biome-ignore lint/correctness/useHookAtTopLevel: isDemoMode is a build-time constant; SessionProvider is not mounted in demo mode
  const { status } = useSession()

  return {
    isAuthenticated: status === 'authenticated',
    isLoading: status === 'loading',
  }
}

/**
 * Check if the current user is a system admin
 * In demo mode, returns false (demo user is not admin)
 */
export function useIsSystemAdmin(): { isSystemAdmin: boolean; isLoading: boolean } {
  if (isDemoMode()) {
    return { isSystemAdmin: false, isLoading: false }
  }

  // biome-ignore lint/correctness/useHookAtTopLevel: isDemoMode is a build-time constant; SessionProvider is not mounted in demo mode
  const { data: session, status } = useSession()

  return {
    isSystemAdmin: session?.user?.isSystemAdmin ?? false,
    isLoading: status === 'loading',
  }
}

/**
 * Get project members (fetched from API)
 * Returns empty array while loading
 * In demo mode, returns demo user and team members
 */
export function useProjectMembers(projectId?: string): UserSummary[] {
  const demo = isDemoMode()
  const { data } = useQuery({
    queryKey: ['project', projectId, 'members'],
    queryFn: async () => {
      const res = await apiFetch(`/api/projects/${projectId}/members`)
      if (!res.ok) {
        throw new HttpError(res.status, 'Failed to fetch project members')
      }
      const responseData = await res.json()
      return responseData.map((m: { user: UserSummary }) => m.user) as UserSummary[]
    },
    // A project still being created has a placeholder id the server does not know
    enabled: areServerIds(projectId) && !demo,
  })

  if (demo) {
    return [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES]
  }

  return data || []
}
