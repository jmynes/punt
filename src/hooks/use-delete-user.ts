'use client'

import { useMutation, useQueryClient } from '@tanstack/react-query'
import { signOut } from 'next-auth/react'
import { apiFetch, withBasePath } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo/demo-config'
import { showToast } from '@/lib/toast'
import { useAdminUndoStore } from '@/stores/admin-undo-store'

interface DeleteUserRequest {
  /** The user to delete, as the Users list shows them */
  user: { id: string; username: string }
  /** Delete the account for good; otherwise it is disabled */
  permanent: boolean
  confirmPassword: string
  totpCode?: string
  isRecoveryCode?: boolean
}

/**
 * Delete (or disable) a user from Admin > Users.
 *
 * On success the user's entries leave the admin undo history: they could only
 * fail from now on. Only theirs: the history is shared with every project's
 * Members and Roles tabs and every user's page, and the entries about other
 * users are still good.
 *
 * @param currentUsername - The signed-in admin, who is signed out after deleting their own account
 * @param onDeleted - Called after another user's account was deleted or disabled
 */
export function useDeleteUser({
  currentUsername,
  onDeleted,
}: {
  currentUsername: string | undefined
  onDeleted: () => void
}) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({
      user,
      permanent,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    }: DeleteUserRequest): Promise<{ action: string }> => {
      if (isDemoMode()) {
        showToast.info('User management is read-only in demo mode')
        return { action: 'demo' }
      }
      const url = permanent
        ? `/api/admin/users/${user.username}?permanent=true`
        : `/api/admin/users/${user.username}`
      const res = await apiFetch(url, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmPassword, totpCode, isRecoveryCode }),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to delete user')
      }
      return res.json()
    },
    onSuccess: (data, { user }) => {
      if (data.action === 'demo') return
      // If the user deleted/disabled themselves, sign them out
      if (user.username === currentUsername) {
        signOut({ redirect: false }).then(() => {
          window.location.href = withBasePath('/login')
        })
        return
      }
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })
      useAdminUndoStore.getState().removeUserActions(user.id)
      showToast.success(data.action === 'deleted' ? 'User permanently deleted' : 'User disabled')
      onDeleted()
    },
    onError: (error) => {
      showToast.error(error.message)
    },
  })
}
