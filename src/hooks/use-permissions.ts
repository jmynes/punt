'use client'

import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { apiFetch } from '@/lib/base-path'
import { DEMO_ROLE, isDemoMode } from '@/lib/demo'
import { HttpError } from '@/lib/http-error'
import { ALL_PERMISSIONS } from '@/lib/permissions/constants'
import type { RoleAssigner, RoleManager } from '@/lib/permissions/role-rank'
import { areServerIds } from '@/lib/temp-id'
import { useRoleSimulationStore } from '@/stores/role-simulation-store'
import type { Permission, RoleSummary } from '@/types'
import { useCurrentUser } from './use-current-user'

// Query keys for permissions
export const permissionKeys = {
  myPermissions: (projectId: string) => ['permissions', 'my', projectId] as const,
}

interface MyPermissionsResponse {
  permissions: Permission[]
  role: RoleSummary
  overrides: Permission[]
  isSystemAdmin: boolean
}

/**
 * Fetch current user's effective permissions in a project.
 * When role simulation is active, returns the simulated role's permissions instead.
 * In demo mode, returns full permissions (owner role).
 */
export function useMyPermissions(projectId: string) {
  const user = useCurrentUser()
  const simulatedRole = useRoleSimulationStore((s) => s.getSimulatedRole(projectId))

  const query = useQuery<MyPermissionsResponse>({
    queryKey: permissionKeys.myPermissions(projectId),
    queryFn: async () => {
      // Demo mode: return full permissions as owner
      if (isDemoMode()) {
        return {
          permissions: ALL_PERMISSIONS,
          role: DEMO_ROLE as RoleSummary,
          overrides: [],
          isSystemAdmin: true,
        }
      }

      const res = await apiFetch(`/api/projects/${projectId}/my-permissions`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch permissions')
      }
      return res.json()
    },
    // A project still being created has a placeholder id the server does not know
    enabled: areServerIds(projectId) && !!user,
    staleTime: 1000 * 60, // 1 minute
  })

  // If simulating a role or member, override the query data with simulated permissions
  const data = useMemo(() => {
    if (simulatedRole && query.data) {
      // When simulating a specific member, combine role permissions + member overrides
      const effectivePermissions = simulatedRole.memberOverrides
        ? [...new Set([...simulatedRole.permissions, ...simulatedRole.memberOverrides])]
        : simulatedRole.permissions

      return {
        permissions: effectivePermissions,
        role: simulatedRole.role,
        overrides: simulatedRole.memberOverrides ?? [],
        // Simulation disables system admin privileges to show true role behavior
        isSystemAdmin: false,
      }
    }
    return query.data
  }, [simulatedRole, query.data])

  return {
    ...query,
    data,
  }
}

/**
 * Fetch the current user's real (non-simulated) permissions.
 * Reuses the same cache as useMyPermissions (the raw API data is identical),
 * but returns it directly without applying simulation overrides.
 */
export function useMyRealPermissions(projectId: string) {
  const user = useCurrentUser()

  return useQuery<MyPermissionsResponse>({
    queryKey: permissionKeys.myPermissions(projectId),
    queryFn: async () => {
      if (isDemoMode()) {
        return {
          permissions: ALL_PERMISSIONS,
          role: DEMO_ROLE as RoleSummary,
          overrides: [],
          isSystemAdmin: true,
        }
      }

      const res = await apiFetch(`/api/projects/${projectId}/my-permissions`)
      if (!res.ok) {
        const error = await res.json()
        throw new HttpError(res.status, error.error || 'Failed to fetch permissions')
      }
      return res.json()
    },
    // A project still being created has a placeholder id the server does not know
    enabled: areServerIds(projectId) && !!user,
    staleTime: 1000 * 60,
  })
}

/**
 * The current user as far as role rank is concerned: what the role pickers
 * need to offer only the roles this user may assign (`assignableRoles` in
 * `@/lib/permissions/role-rank`, the rule the server enforces).
 * Undefined while loading. Respects role simulation when active.
 */
export function useRoleAssigner(projectId: string): RoleAssigner | undefined {
  const { data } = useMyPermissions(projectId)
  const isSystemAdmin = data?.isSystemAdmin
  const rolePosition = data?.role?.position

  return useMemo(
    () =>
      isSystemAdmin === undefined
        ? undefined
        : { isSystemAdmin, rolePosition: rolePosition ?? null },
    [isSystemAdmin, rolePosition],
  )
}

/**
 * The current user as the holder of `members.admin`: their rank and the
 * permissions they hold, which bound what they may do to roles (the rule the
 * server enforces: `canManageRolePosition`, `canGrantPermission`,
 * `canReorderRoles` in `@/lib/permissions/role-rank`).
 * Undefined while loading. Respects role simulation when active.
 */
export function useRoleManager(projectId: string): RoleManager | undefined {
  const { data } = useMyPermissions(projectId)
  const isSystemAdmin = data?.isSystemAdmin
  const rolePosition = data?.role?.position
  const permissions = data?.permissions

  return useMemo(
    () =>
      isSystemAdmin === undefined
        ? undefined
        : { isSystemAdmin, rolePosition: rolePosition ?? null, permissions: permissions ?? [] },
    [isSystemAdmin, rolePosition, permissions],
  )
}

/**
 * Check if the current user has a specific permission in a project.
 * Returns undefined while loading, true/false once loaded.
 * Respects role simulation when active.
 */
export function useHasPermission(projectId: string, permission: Permission): boolean | undefined {
  const { data, isLoading } = useMyPermissions(projectId)

  return useMemo(() => {
    if (isLoading || !data) return undefined
    return data.isSystemAdmin || data.permissions.includes(permission)
  }, [data, isLoading, permission])
}

/**
 * Check if the current user has any of the specified permissions.
 * Respects role simulation when active.
 */
export function useHasAnyPermission(
  projectId: string,
  permissions: Permission[],
): boolean | undefined {
  const { data, isLoading } = useMyPermissions(projectId)

  return useMemo(() => {
    if (isLoading || !data) return undefined
    if (data.isSystemAdmin) return true
    return permissions.some((p) => data.permissions.includes(p))
  }, [data, isLoading, permissions])
}

/**
 * Check if the current user has all of the specified permissions.
 * Respects role simulation when active.
 */
export function useHasAllPermissions(
  projectId: string,
  permissions: Permission[],
): boolean | undefined {
  const { data, isLoading } = useMyPermissions(projectId)

  return useMemo(() => {
    if (isLoading || !data) return undefined
    if (data.isSystemAdmin) return true
    return permissions.every((p) => data.permissions.includes(p))
  }, [data, isLoading, permissions])
}

/**
 * Check if the current user is a system admin.
 */
export function useIsSystemAdmin(): boolean {
  const user = useCurrentUser()
  return user?.isSystemAdmin ?? false
}
