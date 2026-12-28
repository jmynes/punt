'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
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

// Extended member type with effective permissions
export interface MemberDetails extends ProjectMemberWithRole {
  effectivePermissions: Permission[]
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
        const members = demoStorage.getMembers(projectId) as Array<{
          id: string
          roleId: string
          userId: string
          user: {
            id: string
            name: string
            email: string | null
            avatar: string | null
            avatarColor: string | null
          }
          role: { id: string; name: string; position: number }
        }>
        return members.map((m) => ({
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

/**
 * Fetch a single member with details
 */
export function useMember(projectId: string, memberId: string) {
  return useQuery<MemberDetails>({
    queryKey: memberKeys.single(projectId, memberId),
    queryFn: async () => {
      const res = await apiFetch(`/api/projects/${projectId}/members/${memberId}`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch member')
      }
      return res.json()
    },
    enabled: !!projectId && !!memberId,
    staleTime: 1000 * 60,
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
    mutationFn: async ({ memberId, ...data }: UpdateMemberData) => {
      if (isDemoMode()) {
        demoStorage.updateMember(projectId, memberId, data as { roleId: string })
        return {} as MemberDetails
      }
      const res = await apiFetch(`/api/projects/${projectId}/members/${memberId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Tab-Id': getTabId(),
        },
        body: JSON.stringify(data),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to update member')
      }
      return res.json() as Promise<MemberDetails>
    },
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
    mutationFn: async (memberId: string) => {
      if (isDemoMode()) {
        demoStorage.removeMember(projectId, memberId)
        return {}
      }
      const res = await apiFetch(`/api/projects/${projectId}/members/${memberId}`, {
        method: 'DELETE',
        headers: {
          'X-Tab-Id': getTabId(),
        },
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to remove member')
      }
      return res.json()
    },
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
 * The person is named by `userId` (picked from a list, or an undo) or by
 * `identifier`: their exact username or exact email address.
 */
type AddMemberData = { roleId: string } & (
  | { userId: string; identifier?: never }
  | { identifier: string; userId?: never }
)

/**
 * Add a new member to the project
 */
export function useAddMember(projectId: string) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: AddMemberData) => {
      if (isDemoMode()) {
        // The demo has a fixed team, picked from a list
        if (data.userId)
          demoStorage.addMember(projectId, { userId: data.userId, roleId: data.roleId })
        return {} as ProjectMemberWithRole
      }
      const res = await apiFetch(`/api/projects/${projectId}/members`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tab-Id': getTabId(),
        },
        body: JSON.stringify(data),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to add member')
      }
      return res.json() as Promise<ProjectMemberWithRole>
    },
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
      // Demo mode: no available users
      if (isDemoMode()) {
        return { mode: 'browse', users: [] }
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
