'use client'

import { useCallback } from 'react'
import { useUpdateMember } from '@/hooks/queries/use-members'
import { type BulkMemberRoleSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'

interface MemberRoleChangeOptions {
  projectId: string
  members: Array<{
    id: string
    userId: string
    roleId: string
    user: { name: string }
    role: { name: string }
  }>
  roles: Array<{ id: string; name: string }>
}

/**
 * Change a single member's role and register the change for undo.
 *
 * Pushes the same `bulkMemberRoleChange` entry the Roles tab registers, so the
 * Members tab's undo/redo handlers (Ctrl+Z / Ctrl+Y) can reverse it.
 *
 * @returns A function `(memberId, roleId)` that resolves once the update settles
 */
export function useMemberRoleChange({ projectId, members, roles }: MemberRoleChangeOptions) {
  const updateMember = useUpdateMember(projectId)
  const pushBulkMemberRoleChange = useAdminUndoStore((state) => state.pushBulkMemberRoleChange)

  return useCallback(
    async (memberId: string, roleId: string) => {
      const member = members.find((m) => m.id === memberId)
      if (!member || member.roleId === roleId) return

      // Capture snapshot for undo
      const roleChange: BulkMemberRoleSnapshot = {
        membershipId: member.id,
        userId: member.userId,
        userName: member.user.name,
        previousRoleId: member.roleId,
        previousRoleName: member.role.name,
        newRoleId: roleId,
        newRoleName: roles.find((r) => r.id === roleId)?.name || 'role',
      }

      try {
        await updateMember.mutateAsync({ memberId, roleId })
      } catch {
        // useUpdateMember already shows the error toast
        return
      }

      pushBulkMemberRoleChange(projectId, [roleChange])
    },
    [projectId, members, roles, updateMember, pushBulkMemberRoleChange],
  )
}
