'use client'

import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { type AddMemberInput, getDataProvider } from '@/lib/data-provider'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import type { Permission, ProjectMemberWithRole } from '@/types'

// Query keys for members
export const memberKeys = {
  all: ['members'] as const,
  byProject: (projectId: string) => ['members', 'project', projectId] as const,
  single: (projectId: string, memberId: string) =>
    ['members', 'project', projectId, memberId] as const,
}

/**
 * Fetch all members for a project
 * Note: Not using DataProvider because the members-tab needs full ProjectMemberWithRole data,
 * not just UserSummary. The DataProvider's getProjectMembers is for simpler use cases.
 */
export function useProjectMembers(projectId: string) {
  return useQuery<ProjectMemberWithRole[]>({
    queryKey: memberKeys.byProject(projectId),
    queryFn: async () => {
      // Demo mode: return demo member
      if (isDemoMode()) {
        return demoStorage.getMembers(projectId).map((m) => ({
          id: m.id,
          roleId: m.roleId,
          overrides: null,
          userId: m.userId,
          projectId,
          createdAt: new Date(),
          updatedAt: new Date(),
          user: m.user,
          role: m.role,
        }))
      }

      const res = await apiFetch(`/api/projects/${projectId}/members`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch members')
      }
      return res.json()
    },
    enabled: !!projectId,
    staleTime: 1000 * 60, // 1 minute
  })
}

interface UpdateMemberData {
  memberId: string
  roleId?: string
  overrides?: Permission[] | null
}

interface UpdateMemberOptions {
  /**
   * Show the generic "Member updated" toast on success (default). Pass false
   * when the caller announces the change itself, e.g. with an undo hint.
   */
  successToast?: boolean
}

/**
 * Update a member's role or overrides
 */
export function useUpdateMember(
  projectId: string,
  { successToast = true }: UpdateMemberOptions = {},
) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ memberId, ...data }: UpdateMemberData) =>
      getDataProvider(getTabId()).updateMember(projectId, memberId, data),
    onSuccess: (_data, variables) => {
      if (successToast) showToast.success('Member updated')
      queryClient.invalidateQueries({ queryKey: memberKeys.byProject(projectId) })
      queryClient.invalidateQueries({
        queryKey: memberKeys.single(projectId, variables.memberId),
      })
      // Also invalidate roles to update member counts
      queryClient.invalidateQueries({ queryKey: ['roles', 'project', projectId] })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

/**
 * Remove a member from the project
 */
export function useRemoveMember(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (memberId: string) => getDataProvider(getTabId()).removeMember(projectId, memberId),
    onSuccess: () => {
      showToast.success('Member removed')
      queryClient.invalidateQueries({ queryKey: memberKeys.byProject(projectId) })
      // Also invalidate roles to update member counts
      queryClient.invalidateQueries({ queryKey: ['roles', 'project', projectId] })
      // Invalidate available users as the removed member is now available
      queryClient.invalidateQueries({ queryKey: availableUserKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

// Query keys for available users
export const availableUserKeys = {
  all: ['available-users'] as const,
  byProject: (projectId: string) => ['available-users', 'project', projectId] as const,
}

/**
 * Refetch what shows who is a member of a project: its members, its roles
 * (they count their members) and the people who can be added.
 *
 * For a change made outside the project's own pages (a user's page, the admin
 * Users page, undo): the event of the change is not applied by the tab that
 * made it, so that tab has to do this itself.
 *
 * @param projectId - Left out when memberships changed in every project (a
 *   user became a system admin, or that was undone)
 */
export function invalidateMembershipQueries(queryClient: QueryClient, projectId?: string): void {
  const keys =
    projectId === undefined
      ? [memberKeys.all, ['roles', 'project'], availableUserKeys.all]
      : [
          memberKeys.byProject(projectId),
          ['roles', 'project', projectId],
          availableUserKeys.byProject(projectId),
        ]
  for (const queryKey of keys) queryClient.invalidateQueries({ queryKey })
}

/**
 * Add a new member to the project
 */
export function useAddMember(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (data: AddMemberInput) => getDataProvider(getTabId()).addMember(projectId, data),
    onSuccess: () => {
      showToast.success('Member added')
      queryClient.invalidateQueries({ queryKey: memberKeys.byProject(projectId) })
      // Also invalidate roles to update member counts
      queryClient.invalidateQueries({ queryKey: ['roles', 'project', projectId] })
      // Invalidate available users as the added member is no longer available
      queryClient.invalidateQueries({ queryKey: availableUserKeys.byProject(projectId) })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
  })
}

export interface AvailableUser {
  id: string
  username: string
  name: string
  /** Sent to system admins only */
  email?: string | null
  avatar: string | null
  avatarColor: string | null
}

export interface AvailableUsers {
  /**
   * `browse`: `users` lists who can be added. `exact`: there is no list (the
   * server shows a project owner no other accounts while anyone can
   * register); a person is added by exact username or email address.
   */
  mode: 'browse' | 'exact'
  users: AvailableUser[]
}

/**
 * Fetch the users who can be added to the project, and how they can be found
 */
export function useAvailableUsers(projectId: string, search = '') {
  return useQuery<AvailableUsers>({
    queryKey: [...availableUserKeys.byProject(projectId), search],
    queryFn: async () => {
      // Demo mode: the people of the demo who are not members (any more)
      if (isDemoMode()) {
        const members = new Set(demoStorage.getMembers(projectId).map((m) => m.userId))
        const text = search.trim().toLowerCase()
        const users = demoStorage
          .getUsers()
          .filter((user) => !members.has(user.id))
          .filter((user) =>
            [user.name, user.username, user.email].some((v) => v.toLowerCase().includes(text)),
          )
          .map(({ id, username, name, email, avatar, avatarColor }) => ({
            id,
            username,
            name,
            email,
            avatar,
            avatarColor,
          }))
        return { mode: 'browse', users }
      }

      // apiFetch adds the base path itself
      const query = search ? `?${new URLSearchParams({ search })}` : ''
      const res = await apiFetch(`/api/projects/${projectId}/available-users${query}`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch available users')
      }
      return res.json()
    },
    enabled: !!projectId,
    staleTime: 1000 * 30, // 30 seconds
  })
}
