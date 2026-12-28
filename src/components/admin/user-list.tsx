'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckSquare,
  Eye,
  EyeOff,
  Filter,
  Lock,
  Minus,
  MoreHorizontal,
  Search,
  Shield,
  ShieldOff,
  Square,
  Trash2,
  UserCheck,
  User as UserIcon,
  Users,
  UserX,
  X,
} from 'lucide-react'
import Link from 'next/link'
import { signOut } from 'next-auth/react'
import { useCallback, useEffect, useState } from 'react'
import { PageHeader } from '@/components/common'
import { ReauthDialog } from '@/components/profile/reauth-dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button, LoadingButton } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useCurrentUser } from '@/hooks/use-current-user'
import { getTabId } from '@/hooks/use-realtime'
import { apiFetch, withBasePath } from '@/lib/base-path'
import { demoStorage, isDemoMode } from '@/lib/demo'
import { isEditableTarget } from '@/lib/keyboard-utils'
import { showToast } from '@/lib/toast'
import { getAvatarColor, getInitials } from '@/lib/utils'
import {
  type AdminMembershipChanges,
  getUndoMembershipRevert,
  useAdminUndoStore,
  withRedoneMembershipChanges,
} from '@/stores/admin-undo-store'
import { CreateUserDialog } from './create-user-dialog'

interface User {
  id: string
  username: string
  name: string
  email: string
  avatar: string | null
  avatarColor: string | null
  isSystemAdmin: boolean
  isActive: boolean
  totpEnabled: boolean
  hasMcpApiKey: boolean
  hasClaudeChat: boolean
  createdAt: string
  lastLoginAt: string | null
  _count: { projects: number }
}

type SortField = 'name' | 'lastLoginAt' | 'createdAt'
type SortDir = 'asc' | 'desc'
type RoleFilter = 'all' | 'admin' | 'standard'
type BulkAction = 'disable' | 'enable' | 'makeAdmin' | 'removeAdmin' | null

const sortLabels: Record<SortField, string> = {
  name: 'Name',
  lastLoginAt: 'Last Login',
  createdAt: 'Date Created',
}

// Password requirements for new password validation
interface PasswordRequirement {
  label: string
  test: (password: string) => boolean
}

const passwordRequirements: PasswordRequirement[] = [
  { label: 'At least 12 characters', test: (p) => p.length >= 12 },
  { label: 'One uppercase letter', test: (p) => /[A-Z]/.test(p) },
  { label: 'One lowercase letter', test: (p) => /[a-z]/.test(p) },
  { label: 'One number', test: (p) => /[0-9]/.test(p) },
]

export function UserList() {
  const queryClient = useQueryClient()
  const currentUser = useCurrentUser()
  const tabId = getTabId()
  const [deleteUsername, setDeleteUsername] = useState<string | null>(null)
  const [showDeleteReauthDialog, setShowDeleteReauthDialog] = useState(false)
  const [adminToggleUsername, setAdminToggleUsername] = useState<string | null>(null)
  const [showAdminReauthDialog, setShowAdminReauthDialog] = useState(false)
  const [activeToggleUsername, setActiveToggleUsername] = useState<string | null>(null)
  const [showActiveReauthDialog, setShowActiveReauthDialog] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null)
  const [bulkAction, setBulkAction] = useState<BulkAction>(null)

  // Bulk delete confirmation state (requires credentials)
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false)
  const [deletePassword, setDeletePassword] = useState('')
  const [showDeletePassword, setShowDeletePassword] = useState(false)
  const [deleteError, setDeleteError] = useState('')

  // Reset 2FA confirmation state
  const [reset2faUsername, setReset2faUsername] = useState<string | null>(null)
  const [reset2faPassword, setReset2faPassword] = useState('')
  const [showReset2faPassword, setShowReset2faPassword] = useState(false)
  const [reset2faTotpCode, setReset2faTotpCode] = useState('')
  const [reset2faError, setReset2faError] = useState('')
  const [reset2faLoading, setReset2faLoading] = useState(false)

  // Reset password confirmation state
  const [resetPwUsername, setResetPwUsername] = useState<string | null>(null)
  const [resetPwNewPassword, setResetPwNewPassword] = useState('')
  const [showResetPwNewPassword, setShowResetPwNewPassword] = useState(false)
  const [resetPwAdminPassword, setResetPwAdminPassword] = useState('')
  const [showResetPwAdminPassword, setShowResetPwAdminPassword] = useState(false)
  const [resetPwTotpCode, setResetPwTotpCode] = useState('')
  const [resetPwError, setResetPwError] = useState('')
  const [resetPwLoading, setResetPwLoading] = useState(false)

  // Undo store
  const {
    pushUserDisable,
    pushUserEnable,
    pushUserMakeAdmin,
    pushUserRemoveAdmin,
    undo,
    redo,
    replaceUndoAction,
    canUndo,
    canRedo,
    clear: clearUndoHistory,
  } = useAdminUndoStore()

  // Filter and sort state
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<SortField>('name')
  const [sortDir, setSortDir] = useState<SortDir>('asc')
  const [roleFilter, setRoleFilter] = useState<RoleFilter>('all')
  const [minProjects, setMinProjects] = useState('')
  const [maxProjects, setMaxProjects] = useState('')

  // Build query string
  const buildQueryString = () => {
    const params = new URLSearchParams()
    if (search) params.set('search', search)
    params.set('sort', sort)
    params.set('sortDir', sortDir)
    if (roleFilter !== 'all') params.set('role', roleFilter)
    if (minProjects) params.set('minProjects', minProjects)
    if (maxProjects) params.set('maxProjects', maxProjects)
    return params.toString()
  }

  const {
    data: users,
    isLoading,
    error,
  } = useQuery<User[]>({
    queryKey: ['admin', 'users', search, sort, sortDir, roleFilter, minProjects, maxProjects],
    queryFn: async () => {
      // Demo mode: return demo users
      if (isDemoMode()) {
        let demoUsers = demoStorage.getUsers()

        // Apply filters
        if (search) {
          const searchLower = search.toLowerCase()
          demoUsers = demoUsers.filter(
            (u) =>
              u.name.toLowerCase().includes(searchLower) ||
              u.email.toLowerCase().includes(searchLower),
          )
        }
        if (roleFilter === 'admin') {
          demoUsers = demoUsers.filter((u) => u.isSystemAdmin)
        } else if (roleFilter === 'standard') {
          demoUsers = demoUsers.filter((u) => !u.isSystemAdmin)
        }

        // Apply sorting
        demoUsers.sort((a, b) => {
          let cmp = 0
          if (sort === 'name') cmp = a.name.localeCompare(b.name)
          else if (sort === 'createdAt') cmp = a.createdAt.localeCompare(b.createdAt)
          else if (sort === 'lastLoginAt')
            cmp = (a.lastLoginAt || '').localeCompare(b.lastLoginAt || '')
          return sortDir === 'asc' ? cmp : -cmp
        })

        return demoUsers
      }

      const queryString = buildQueryString()
      const res = await apiFetch(`/api/admin/users?${queryString}`)
      if (!res.ok) {
        throw new Error('Failed to fetch users')
      }
      return res.json()
    },
  })

  // Clear selection when users change (e.g., after delete)
  useEffect(() => {
    if (users) {
      const validIds = new Set(users.map((u) => u.id))
      setSelectedIds((prev) => {
        const newSelection = new Set([...prev].filter((id) => validIds.has(id)))
        return newSelection.size !== prev.size ? newSelection : prev
      })
    }
  }, [users])

  const updateUser = useMutation({
    mutationFn: async ({
      username,
      updates,
      previousUser,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    }: {
      username: string
      updates: Partial<User>
      previousUser?: User
      confirmPassword?: string
      totpCode?: string
      isRecoveryCode?: boolean
    }) => {
      if (isDemoMode()) {
        // Demo mode: simulate success
        showToast.info('User management is read-only in demo mode')
        return { user: { username, ...updates }, updates, previousUser }
      }
      const body: Record<string, unknown> = { ...updates }
      if (confirmPassword) body.confirmPassword = confirmPassword
      if (totpCode) body.totpCode = totpCode
      if (isRecoveryCode) body.isRecoveryCode = isRecoveryCode
      const res = await apiFetch(`/api/admin/users/${username}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const error = await res.json()
        throw new Error(error.error || 'Failed to update user')
      }
      const updatedUser = await res.json()
      return { user: updatedUser, updates, previousUser }
    },
    onSuccess: ({ user, updates, previousUser }) => {
      if (isDemoMode()) return

      // If the user disabled or demoted themselves, sign them out
      if (user.username === currentUser?.username) {
        if (
          ('isActive' in updates && updates.isActive === false) ||
          ('isSystemAdmin' in updates && updates.isSystemAdmin === false)
        ) {
          signOut({ redirect: false }).then(() => {
            window.location.href = withBasePath('/login')
          })
          return
        }
      }

      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      // Track for undo and show toast
      if (previousUser) {
        const userSnapshot = {
          id: previousUser.id,
          username: previousUser.username,
          name: previousUser.name,
          email: previousUser.email,
          isSystemAdmin: previousUser.isSystemAdmin,
          isActive: previousUser.isActive,
        }

        if ('isSystemAdmin' in updates) {
          if (updates.isSystemAdmin) {
            // Keep the memberships the promotion created/changed so undo can restore them
            pushUserMakeAdmin([{ ...userSnapshot, membershipChanges: user.membershipChanges }])
            showToast.success(`${user.name} is now an admin (Ctrl+Z to undo)`)
          } else {
            pushUserRemoveAdmin([userSnapshot])
            showToast.success(`${user.name} is no longer an admin (Ctrl+Z to undo)`)
          }
        }

        if ('isActive' in updates) {
          if (updates.isActive === false) {
            pushUserDisable([userSnapshot])
            showToast.success(`${user.name} has been disabled (Ctrl+Z to undo)`)
          } else {
            pushUserEnable([userSnapshot])
            showToast.success(`${user.name} has been enabled (Ctrl+Z to undo)`)
          }
        }
      }
    },
    onError: (error) => {
      showToast.error(error.message)
    },
  })

  const deleteUser = useMutation({
    mutationFn: async ({
      username,
      permanent,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    }: {
      username: string
      permanent: boolean
      confirmPassword: string
      totpCode?: string
      isRecoveryCode?: boolean
    }) => {
      if (isDemoMode()) {
        showToast.info('User management is read-only in demo mode')
        return { action: 'demo' }
      }
      const url = permanent
        ? `/api/admin/users/${username}?permanent=true`
        : `/api/admin/users/${username}`
      const res = await fetch(url, {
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
    onSuccess: (data) => {
      if (data.action === 'demo') return
      // If the user deleted/disabled themselves, sign them out
      if (deleteUsername === currentUser?.username) {
        signOut({ redirect: false }).then(() => {
          window.location.href = withBasePath('/login')
        })
        return
      }
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })
      clearUndoHistory()
      showToast.success(data.action === 'deleted' ? 'User permanently deleted' : 'User disabled')
      setDeleteUsername(null)
      setShowDeleteReauthDialog(false)
    },
    onError: (error) => {
      showToast.error(error.message)
    },
  })

  // Bulk update mutation
  const bulkUpdateUsers = useMutation({
    mutationFn: async ({ userIds, updates }: { userIds: string[]; updates: Partial<User> }) => {
      // Filter to only users who actually need the change
      let usersToUpdate = users?.filter((u) => userIds.includes(u.id)) || []
      let skipped = 0

      if ('isSystemAdmin' in updates) {
        // Only update users whose admin status differs from the target
        const targetAdminStatus = updates.isSystemAdmin
        const usersNeedingChange = usersToUpdate.filter(
          (u) => u.isSystemAdmin !== targetAdminStatus,
        )
        skipped = usersToUpdate.length - usersNeedingChange.length
        usersToUpdate = usersNeedingChange
      }

      if (usersToUpdate.length === 0) {
        return { succeeded: 0, failed: 0, skipped, updates, updatedUsers: [] }
      }

      const results = await Promise.allSettled(
        usersToUpdate.map((user) =>
          apiFetch(`/api/admin/users/${user.username}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({ ...updates, skipReauth: true }),
          }).then((res) => {
            if (!res.ok) throw new Error('Failed')
            return res.json()
          }),
        ),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled').length
      const failed = results.filter((r) => r.status === 'rejected').length
      // Pair each user that was updated with the membership changes the server reported
      const updatedUsers = usersToUpdate.flatMap((user, index) => {
        const result = results[index]
        if (result.status !== 'fulfilled') return []
        const membershipChanges: AdminMembershipChanges | undefined =
          result.value?.membershipChanges
        return [{ user, membershipChanges }]
      })
      return { succeeded, failed, skipped, updates, updatedUsers }
    },
    onSuccess: ({ succeeded, failed, skipped, updates, updatedUsers }) => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      // Track admin changes for undo
      if ('isSystemAdmin' in updates && succeeded > 0) {
        const userSnapshots = updatedUsers.map(({ user: u, membershipChanges }) => ({
          id: u.id,
          username: u.username,
          name: u.name,
          email: u.email,
          isSystemAdmin: u.isSystemAdmin,
          isActive: u.isActive,
          ...(updates.isSystemAdmin && { membershipChanges }),
        }))

        if (updates.isSystemAdmin) {
          pushUserMakeAdmin(userSnapshots)
        } else {
          pushUserRemoveAdmin(userSnapshots)
        }
      }

      // Handle case where all users were already in the target state
      if (succeeded === 0 && skipped > 0 && failed === 0) {
        const state =
          'isSystemAdmin' in updates
            ? updates.isSystemAdmin
              ? 'admins'
              : 'non-admins'
            : 'in that state'
        showToast.info(
          `All ${skipped} selected user${skipped !== 1 ? 's were' : ' was'} already ${state}`,
        )
        setSelectedIds(new Set())
        setBulkAction(null)
        return
      }

      // Create specific message for admin status changes
      let message: string
      if ('isSystemAdmin' in updates) {
        const action = updates.isSystemAdmin ? 'granted super admin to' : 'removed super admin from'
        message = `Successfully ${action} ${succeeded} user${succeeded !== 1 ? 's' : ''}`
      } else {
        message = `Updated ${succeeded} user${succeeded !== 1 ? 's' : ''}`
      }

      const extra =
        skipped > 0
          ? ` (${skipped} already ${updates.isSystemAdmin ? 'super admin' : 'not super admin'})`
          : ''

      if (failed === 0) {
        showToast.success(`${message}${extra} (Ctrl+Z to undo)`)
      } else {
        showToast.warning(`${message}, failed ${failed}`)
      }
      setSelectedIds(new Set())
      setBulkAction(null)
    },
    onError: () => {
      showToast.error('Bulk update failed')
      setBulkAction(null)
    },
  })

  // Bulk disable - undoable (only affects currently active users)
  const bulkDisableUsers = useMutation({
    mutationFn: async (userIds: string[]) => {
      // Filter to only users who are currently active
      const usersToDisable = users?.filter((u) => userIds.includes(u.id) && u.isActive) || []
      if (usersToDisable.length === 0) {
        return { succeeded: 0, failed: 0, skipped: userIds.length, actualUsers: [] }
      }

      const results = await Promise.allSettled(
        usersToDisable.map((user) =>
          apiFetch(`/api/admin/users/${user.username}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({ isActive: false, skipReauth: true }),
          }).then((res) => {
            if (!res.ok) throw new Error('Failed')
            return res.json()
          }),
        ),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled').length
      const failed = results.filter((r) => r.status === 'rejected').length
      const skipped = userIds.length - usersToDisable.length
      return { succeeded, failed, skipped, actualUsers: usersToDisable }
    },
    onSuccess: ({ succeeded, failed, skipped, actualUsers }) => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      // Store for undo - only the users that were actually disabled
      if (actualUsers.length > 0 && succeeded > 0) {
        pushUserDisable(
          actualUsers.slice(0, succeeded).map((u) => ({
            id: u.id,
            username: u.username,
            name: u.name,
            email: u.email,
            isSystemAdmin: u.isSystemAdmin,
            isActive: true, // They were active before
          })),
        )
      }

      if (succeeded === 0 && skipped > 0 && failed === 0) {
        showToast.info(
          `All ${skipped} selected user${skipped !== 1 ? 's were' : ' was'} already disabled`,
        )
      } else if (failed === 0) {
        const msg = `Disabled ${succeeded} user${succeeded !== 1 ? 's' : ''}`
        const extra = skipped > 0 ? ` (${skipped} already disabled)` : ''
        showToast.success(`${msg}${extra} (Ctrl+Z to undo)`)
      } else {
        showToast.warning(`Disabled ${succeeded}, failed ${failed}`)
      }
      setSelectedIds(new Set())
      setBulkAction(null)
    },
    onError: () => {
      showToast.error('Bulk disable failed')
      setBulkAction(null)
    },
  })

  // Bulk enable - undoable (only affects currently disabled users)
  const bulkEnableUsers = useMutation({
    mutationFn: async (userIds: string[]) => {
      // Filter to only users who are currently disabled
      const usersToEnable = users?.filter((u) => userIds.includes(u.id) && !u.isActive) || []
      if (usersToEnable.length === 0) {
        return { succeeded: 0, failed: 0, skipped: userIds.length, actualUsers: [] }
      }

      const results = await Promise.allSettled(
        usersToEnable.map((user) =>
          apiFetch(`/api/admin/users/${user.username}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({ isActive: true, skipReauth: true }),
          }).then((res) => {
            if (!res.ok) throw new Error('Failed')
            return res.json()
          }),
        ),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled').length
      const failed = results.filter((r) => r.status === 'rejected').length
      const skipped = userIds.length - usersToEnable.length
      return { succeeded, failed, skipped, actualUsers: usersToEnable }
    },
    onSuccess: ({ succeeded, failed, skipped, actualUsers }) => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      // Store for undo - only the users that were actually enabled
      if (actualUsers.length > 0 && succeeded > 0) {
        pushUserEnable(
          actualUsers.slice(0, succeeded).map((u) => ({
            id: u.id,
            username: u.username,
            name: u.name,
            email: u.email,
            isSystemAdmin: u.isSystemAdmin,
            isActive: false, // They were disabled before
          })),
        )
      }

      if (succeeded === 0 && skipped > 0 && failed === 0) {
        showToast.info(
          `All ${skipped} selected user${skipped !== 1 ? 's were' : ' was'} already enabled`,
        )
      } else if (failed === 0) {
        const msg = `Enabled ${succeeded} user${succeeded !== 1 ? 's' : ''}`
        const extra = skipped > 0 ? ` (${skipped} already enabled)` : ''
        showToast.success(`${msg}${extra} (Ctrl+Z to undo)`)
      } else {
        showToast.warning(`Enabled ${succeeded}, failed ${failed}`)
      }
      setSelectedIds(new Set())
      setBulkAction(null)
    },
    onError: () => {
      showToast.error('Bulk enable failed')
      setBulkAction(null)
    },
  })

  // Bulk permanent delete - requires credential verification
  const bulkPermanentDeleteUsers = useMutation({
    mutationFn: async ({ usernames, password }: { usernames: string[]; password: string }) => {
      // First verify credentials
      const verifyRes = await apiFetch('/api/auth/verify-credentials', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
        body: JSON.stringify({ password }),
      })

      if (!verifyRes.ok) {
        const error = await verifyRes.json()
        throw new Error(error.error || 'Invalid credentials')
      }

      // Now delete users permanently
      const results = await Promise.allSettled(
        usernames.map((uname) =>
          apiFetch(`/api/admin/users/${uname}?permanent=true`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({ confirmPassword: password }),
          }).then((res) => {
            if (!res.ok) throw new Error('Failed')
            return res.json()
          }),
        ),
      )
      const succeeded = results.filter((r) => r.status === 'fulfilled').length
      const failed = results.filter((r) => r.status === 'rejected').length
      return { succeeded, failed }
    },
    onSuccess: ({ succeeded, failed }) => {
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      if (failed === 0) {
        showToast.success(`Permanently deleted ${succeeded} user${succeeded !== 1 ? 's' : ''}`)
      } else {
        showToast.warning(`Deleted ${succeeded}, failed ${failed}`)
      }
      setSelectedIds(new Set())
      closeBulkDeleteDialog()
    },
    onError: (error) => {
      setDeleteError(error.message)
    },
  })

  const closeBulkDeleteDialog = () => {
    setBulkDeleteOpen(false)
    setDeletePassword('')
    setShowDeletePassword(false)
    setDeleteError('')
  }

  const openBulkDeleteDialog = () => {
    setDeleteError('')
    setBulkDeleteOpen(true)
  }

  const closeReset2faDialog = () => {
    setReset2faUsername(null)
    setReset2faPassword('')
    setShowReset2faPassword(false)
    setReset2faTotpCode('')
    setReset2faError('')
    setReset2faLoading(false)
  }

  const handleReset2fa = async () => {
    if (!reset2faUsername || !reset2faPassword) {
      setReset2faError('Password is required')
      return
    }

    setReset2faLoading(true)
    setReset2faError('')

    try {
      const body: { password: string; totpCode?: string } = {
        password: reset2faPassword,
      }
      if (reset2faTotpCode) {
        body.totpCode = reset2faTotpCode
      }

      const res = await apiFetch(`/api/admin/users/${reset2faUsername}/2fa`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'x-tab-id': getTabId(),
        },
        body: JSON.stringify(body),
      })

      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error ?? 'Failed to reset 2FA')
      }

      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })
      const targetUser = users?.find((u) => u.username === reset2faUsername)
      showToast.success(
        `Two-factor authentication reset for ${targetUser?.name ?? reset2faUsername}`,
      )
      closeReset2faDialog()
    } catch (error) {
      setReset2faError(error instanceof Error ? error.message : 'Failed to reset 2FA')
    } finally {
      setReset2faLoading(false)
    }
  }

  const closeResetPwDialog = () => {
    setResetPwUsername(null)
    setResetPwNewPassword('')
    setShowResetPwNewPassword(false)
    setResetPwAdminPassword('')
    setShowResetPwAdminPassword(false)
    setResetPwTotpCode('')
    setResetPwError('')
    setResetPwLoading(false)
  }

  const handleResetPassword = async () => {
    if (!resetPwUsername || !resetPwNewPassword || !resetPwAdminPassword) {
      setResetPwError('New password and your password are required')
      return
    }

    setResetPwLoading(true)
    setResetPwError('')

    try {
      const body: {
        password: string
        confirmPassword: string
        totpCode?: string
      } = {
        password: resetPwNewPassword,
        confirmPassword: resetPwAdminPassword,
      }
      if (resetPwTotpCode) {
        body.totpCode = resetPwTotpCode
      }

      const res = await apiFetch(`/api/admin/users/${resetPwUsername}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-tab-id': getTabId(),
        },
        body: JSON.stringify(body),
      })

      if (!res.ok) {
        const data = await res.json()
        throw new Error(data.error ?? 'Failed to reset password')
      }

      const targetUser = users?.find((u) => u.username === resetPwUsername)
      showToast.success(`Password reset for ${targetUser?.name ?? resetPwUsername}`)
      closeResetPwDialog()
    } catch (error) {
      setResetPwError(error instanceof Error ? error.message : 'Failed to reset password')
    } finally {
      setResetPwLoading(false)
    }
  }

  // Handle undo - reverse the last action
  const handleUndo = useCallback(async () => {
    const action = undo()
    if (!action) return

    // Skip member-related actions - those are handled elsewhere
    if (
      action.type === 'memberRoleChange' ||
      action.type === 'memberAdd' ||
      action.type === 'memberRemove' ||
      action.type === 'bulkMemberRoleChange'
    ) {
      return
    }

    try {
      let updates: Partial<User>
      let verb: string

      switch (action.type) {
        case 'userDisable':
          updates = { isActive: true }
          verb = 'Re-enabled'
          break
        case 'userEnable':
          updates = { isActive: false }
          verb = 'Re-disabled'
          break
        case 'userMakeAdmin':
          updates = { isSystemAdmin: false }
          verb = 'Removed admin from'
          break
        case 'userRemoveAdmin':
          updates = { isSystemAdmin: true }
          verb = 'Restored admin to'
          break
      }

      await Promise.all(
        action.users.map((user) =>
          apiFetch(`/api/admin/users/${user.username}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({
              ...updates,
              skipReauth: true,
              // Undoing "Make admin" also restores the project memberships the
              // promotion created or changed
              ...getUndoMembershipRevert(action, user),
            }),
          }),
        ),
      )
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      showToast.success(
        `${verb} ${action.users.length} user${action.users.length !== 1 ? 's' : ''} (Ctrl+Y to redo)`,
      )
    } catch {
      showToast.error('Failed to undo')
    }
  }, [undo, queryClient, tabId])

  // Handle redo - repeat the action
  const handleRedo = useCallback(async () => {
    const action = redo()
    if (!action) return

    // Skip member-related actions - those are handled elsewhere
    if (
      action.type === 'memberRoleChange' ||
      action.type === 'memberAdd' ||
      action.type === 'memberRemove' ||
      action.type === 'bulkMemberRoleChange'
    ) {
      return
    }

    try {
      let updates: Partial<User>
      let verb: string

      switch (action.type) {
        case 'userDisable':
          updates = { isActive: false }
          verb = 'Re-disabled'
          break
        case 'userEnable':
          updates = { isActive: true }
          verb = 'Re-enabled'
          break
        case 'userMakeAdmin':
          updates = { isSystemAdmin: true }
          verb = 'Re-granted admin to'
          break
        case 'userRemoveAdmin':
          updates = { isSystemAdmin: false }
          verb = 'Re-removed admin from'
          break
      }

      const responses = await Promise.all(
        action.users.map((user) =>
          apiFetch(`/api/admin/users/${user.username}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
            body: JSON.stringify({ ...updates, skipReauth: true }),
          }),
        ),
      )

      // Redoing "Make admin" creates new memberships: record them on the
      // action so the next undo removes these, not the ones from the first run
      if (action.type === 'userMakeAdmin') {
        const membershipChanges = await Promise.all(
          responses.map(async (response): Promise<AdminMembershipChanges | undefined> => {
            const data = response.ok ? await response.json().catch(() => null) : null
            return data?.membershipChanges
          }),
        )
        replaceUndoAction(action, withRedoneMembershipChanges(action, membershipChanges))
      }
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      showToast.success(
        `${verb} ${action.users.length} user${action.users.length !== 1 ? 's' : ''} (Ctrl+Z to undo)`,
      )
    } catch {
      showToast.error('Failed to redo')
    }
  }, [redo, replaceUndoAction, queryClient, tabId])

  // Keyboard shortcuts for undo/redo
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't handle shortcuts when typing in inputs
      if (isEditableTarget(e)) {
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault()
        if (canUndo()) handleUndo()
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) {
        e.preventDefault()
        if (canRedo()) handleRedo()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleUndo, handleRedo, canUndo, canRedo])

  const userToDelete = deleteUsername ? users?.find((u) => u.username === deleteUsername) : null
  const userToToggleAdmin = adminToggleUsername
    ? users?.find((u) => u.username === adminToggleUsername)
    : null
  const userToToggleActive = activeToggleUsername
    ? users?.find((u) => u.username === activeToggleUsername)
    : null
  const selectedUsers = users?.filter((u) => selectedIds.has(u.id)) || []
  const allSelectedEnabled = selectedUsers.length > 0 && selectedUsers.every((u) => u.isActive)
  const allSelectedDisabled = selectedUsers.length > 0 && selectedUsers.every((u) => !u.isActive)
  const allSelectedAdmin = selectedUsers.length > 0 && selectedUsers.every((u) => u.isSystemAdmin)
  const allSelectedNonAdmin =
    selectedUsers.length > 0 && selectedUsers.every((u) => !u.isSystemAdmin)

  // Separate current user from other users
  const currentUserData = users?.find((u) => u.id === currentUser?.id)
  const otherUsers = users?.filter((u) => u.id !== currentUser?.id) || []

  const formatDate = (dateString: string | null) => {
    if (!dateString) return 'Never'
    return new Date(dateString).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  }

  const hasActiveFilters = search || roleFilter !== 'all' || minProjects || maxProjects

  const clearFilters = () => {
    setSearch('')
    setRoleFilter('all')
    setMinProjects('')
    setMaxProjects('')
  }

  const toggleSortDirection = () => {
    setSortDir(sortDir === 'asc' ? 'desc' : 'asc')
  }

  // Selection helpers
  const handleSelect = (userId: string, shiftKey: boolean) => {
    // Shift-click range selection/deselection
    if (shiftKey && lastSelectedId && users) {
      const userIds = users.map((u) => u.id)
      const lastIndex = userIds.indexOf(lastSelectedId)
      const currentIndex = userIds.indexOf(userId)

      if (lastIndex !== -1 && currentIndex !== -1) {
        const start = Math.min(lastIndex, currentIndex)
        const end = Math.max(lastIndex, currentIndex)
        const rangeIds = userIds.slice(start, end + 1)

        setSelectedIds((prev) => {
          const next = new Set(prev)
          // Check if all in range are selected - if so, deselect them
          const allSelected = rangeIds.every((id) => prev.has(id))
          for (const id of rangeIds) {
            if (allSelected) {
              next.delete(id)
            } else {
              next.add(id)
            }
          }
          return next
        })
        return
      }
    }

    // Normal toggle
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(userId)) {
        next.delete(userId)
      } else {
        next.add(userId)
      }
      return next
    })
    setLastSelectedId(userId)
  }

  const toggleSelect = (userId: string) => {
    handleSelect(userId, false)
  }

  const selectAll = () => {
    if (users) {
      // Exclude current user from select all
      setSelectedIds(new Set(users.filter((u) => u.id !== currentUser?.id).map((u) => u.id)))
    }
  }

  const selectNone = () => {
    setSelectedIds(new Set())
  }

  // Check if all "other" users are selected (excluding current user)
  const selectableUsers = users?.filter((u) => u.id !== currentUser?.id) || []
  const allSelected = selectableUsers.length > 0 && selectedIds.size >= selectableUsers.length
  const someSelected = selectedIds.size > 0 && !allSelected

  // Render a user card
  const renderUserCard = (user: User, isCurrentUser: boolean) => {
    const isSelected = selectedIds.has(user.id)
    return (
      <Card
        key={user.id}
        onMouseDown={(e) => {
          if (e.shiftKey) e.preventDefault()
        }}
        onClick={(e) => handleSelect(user.id, e.shiftKey)}
        className={`border-zinc-800 bg-zinc-900/50 transition-all duration-150 cursor-pointer ${
          isSelected
            ? 'ring-1 ring-amber-500/50 bg-amber-500/5 border-amber-500/30'
            : 'hover:bg-zinc-900/80'
        }`}
      >
        <CardContent className="flex items-center justify-between p-4">
          <div className="flex items-center gap-3">
            <Checkbox
              checked={isSelected}
              onCheckedChange={() => toggleSelect(user.id)}
              onClick={(e) => e.stopPropagation()}
              className="border-zinc-500 data-[state=checked]:border-amber-500 data-[state=checked]:bg-amber-600"
            />
            <Link
              href={`/users/${user.username}?from=admin-users`}
              onClick={(e) => e.stopPropagation()}
              className="group/profile flex items-center gap-3 text-inherit hover:text-zinc-50 transition-colors"
            >
              <Avatar>
                <AvatarImage src={user.avatar || undefined} />
                <AvatarFallback
                  className="text-xs text-white font-medium"
                  style={{
                    backgroundColor: user.avatarColor || getAvatarColor(user.id || user.name),
                  }}
                >
                  {getInitials(user.name)}
                </AvatarFallback>
              </Avatar>
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-zinc-100 group-hover/profile:underline">
                    {user.name}
                  </span>
                  {isCurrentUser && (
                    <Badge
                      variant="outline"
                      className="text-[10px] px-1.5 py-0 h-4 border-amber-600 text-amber-500"
                    >
                      You
                    </Badge>
                  )}
                  {user.isSystemAdmin && (
                    <Badge variant="outline" className="border-amber-500 text-amber-500 text-xs">
                      Super Admin
                    </Badge>
                  )}
                  {!user.isActive && (
                    <Badge variant="outline" className="border-red-500 text-red-500 text-xs">
                      Disabled
                    </Badge>
                  )}
                  {user.totpEnabled && (
                    <Badge
                      variant="outline"
                      className="border-emerald-500 text-emerald-500 text-xs"
                    >
                      2FA
                    </Badge>
                  )}
                  {user.hasMcpApiKey && (
                    <Badge variant="outline" className="border-purple-500 text-purple-500 text-xs">
                      MCP
                    </Badge>
                  )}
                  {user.hasClaudeChat && (
                    <Badge variant="outline" className="border-orange-500 text-orange-500 text-xs">
                      Claude
                    </Badge>
                  )}
                </div>
                <span className="text-sm text-zinc-500">{user.email}</span>
              </div>
            </Link>
          </div>

          <div className="flex items-center gap-6">
            <div className="text-right hidden sm:block">
              <div className="text-xs text-zinc-500">Last login</div>
              <div className="text-sm text-zinc-400">{formatDate(user.lastLoginAt)}</div>
            </div>
            <div className="text-right hidden md:block">
              <div className="text-xs text-zinc-500">Created</div>
              <div className="text-sm text-zinc-400">{formatDate(user.createdAt)}</div>
            </div>
            <span className="text-sm text-zinc-500 min-w-[80px] text-right">
              {user._count.projects} project{user._count.projects !== 1 ? 's' : ''}
            </span>

            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="text-zinc-400 hover:text-zinc-100"
                  onClick={(e) => e.stopPropagation()}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="bg-zinc-900 border-zinc-800"
                onClick={(e) => e.stopPropagation()}
              >
                <DropdownMenuItem
                  asChild
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  <Link href={`/users/${user.username}?from=admin-users`}>
                    <UserIcon className="h-4 w-4 mr-2" />
                    View profile
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem
                  onClick={() => {
                    setAdminToggleUsername(user.username)
                    setShowAdminReauthDialog(true)
                  }}
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  {user.isSystemAdmin ? (
                    <>
                      <ShieldOff className="h-4 w-4 mr-2" />
                      Remove admin
                    </>
                  ) : (
                    <>
                      <Shield className="h-4 w-4 mr-2" />
                      Make admin
                    </>
                  )}
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem
                  onClick={() => {
                    setActiveToggleUsername(user.username)
                    setShowActiveReauthDialog(true)
                  }}
                  className={
                    user.isActive
                      ? 'text-red-400 focus:text-red-300 focus:bg-zinc-800'
                      : 'text-green-400 focus:text-green-300 focus:bg-zinc-800'
                  }
                >
                  {user.isActive ? (
                    <>
                      <UserX className="h-4 w-4 mr-2" />
                      Disable user
                    </>
                  ) : (
                    <>
                      <UserCheck className="h-4 w-4 mr-2" />
                      Enable user
                    </>
                  )}
                </DropdownMenuItem>
                {user.totpEnabled && (
                  <>
                    <DropdownMenuSeparator className="bg-zinc-800" />
                    <DropdownMenuItem
                      onClick={() => {
                        setReset2faError('')
                        setReset2faUsername(user.username)
                      }}
                      className="text-amber-400 focus:text-amber-300 focus:bg-zinc-800"
                    >
                      <ShieldOff className="h-4 w-4 mr-2" />
                      Reset 2FA
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem
                  onClick={() => {
                    setResetPwError('')
                    setResetPwUsername(user.username)
                  }}
                  className="text-amber-400 focus:text-amber-300 focus:bg-zinc-800"
                >
                  <Lock className="h-4 w-4 mr-2" />
                  Reset password
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={async () => {
                    try {
                      const res = await apiFetch(`/api/admin/users/${user.username}/rate-limits`, {
                        method: 'DELETE',
                      })
                      if (res.ok) {
                        const data = await res.json()
                        showToast.success(
                          data.deleted > 0
                            ? `Cleared ${data.deleted} rate limit${data.deleted === 1 ? '' : 's'} for ${user.name}`
                            : `No rate limits to clear for ${user.name}`,
                        )
                      } else {
                        showToast.error('Failed to reset rate limits')
                      }
                    } catch {
                      showToast.error('Failed to reset rate limits')
                    }
                  }}
                  className="text-zinc-400 focus:text-zinc-300 focus:bg-zinc-800"
                >
                  <Shield className="h-4 w-4 mr-2" />
                  Reset rate limits
                </DropdownMenuItem>
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem
                  onClick={() => setDeleteUsername(user.username)}
                  className="text-red-400 focus:text-red-300 focus:bg-zinc-800"
                >
                  <Trash2 className="h-4 w-4 mr-2" />
                  Delete permanently
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </CardContent>
      </Card>
    )
  }

  // Bulk action handlers
  const handleBulkAction = (action: BulkAction) => {
    if (!action || selectedIds.size === 0) return
    setBulkAction(action)
  }

  const confirmBulkAction = () => {
    const ids = [...selectedIds]
    switch (bulkAction) {
      case 'disable':
        bulkDisableUsers.mutate(ids)
        break
      case 'enable':
        bulkEnableUsers.mutate(ids)
        break
      case 'makeAdmin':
        bulkUpdateUsers.mutate({ userIds: ids, updates: { isSystemAdmin: true } })
        break
      case 'removeAdmin':
        bulkUpdateUsers.mutate({ userIds: ids, updates: { isSystemAdmin: false } })
        break
    }
  }

  const handleBulkDelete = () => {
    if (!deletePassword) {
      setDeleteError('Please enter your password')
      return
    }
    bulkPermanentDeleteUsers.mutate({
      usernames: selectedUsers.map((u) => u.username),
      password: deletePassword,
    })
  }

  const getBulkActionDescription = () => {
    const count = selectedIds.size
    switch (bulkAction) {
      case 'disable':
        return `Disable ${count} user${count !== 1 ? 's' : ''}? They won't be able to log in. This action can be undone.`
      case 'enable':
        return `Enable ${count} user${count !== 1 ? 's' : ''}? They will be able to log in again.`
      case 'makeAdmin':
        return `Grant super admin privileges to ${count} user${count !== 1 ? 's' : ''}?`
      case 'removeAdmin':
        return `Remove super admin privileges from ${count} user${count !== 1 ? 's' : ''}?`
      default:
        return ''
    }
  }

  return (
    <div className="flex-1 flex flex-col overflow-hidden min-h-0">
      {/* Header */}
      <PageHeader
        icon={Users}
        category="Admin"
        title="User Management"
        description={
          users ? `${users.length} users in the system` : 'Manage user accounts and permissions'
        }
        variant="hero"
        accentColor="blue"
      >
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="border-zinc-700">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="bg-zinc-900 border-zinc-800">
              <DropdownMenuItem
                onClick={async () => {
                  try {
                    const res = await apiFetch('/api/admin/rate-limits', {
                      method: 'DELETE',
                    })
                    if (res.ok) {
                      const data = await res.json()
                      showToast.success(
                        data.deleted > 0
                          ? `Cleared ${data.deleted} auth rate limit${data.deleted === 1 ? '' : 's'}`
                          : 'No auth rate limits to clear',
                      )
                    } else {
                      showToast.error('Failed to clear rate limits')
                    }
                  } catch {
                    showToast.error('Failed to clear rate limits')
                  }
                }}
                className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
              >
                <Shield className="h-4 w-4 mr-2" />
                Clear all auth rate limits
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <CreateUserDialog />
        </div>
      </PageHeader>

      <div className="flex-1 flex flex-col min-h-0 mx-auto w-full max-w-4xl px-6 pb-6">
        {/* Search and filters toolbar - fixed */}
        <div className="flex flex-col gap-3 mb-4 flex-shrink-0">
          <div className="flex flex-wrap gap-3">
            {/* Search */}
            <div className="relative flex-1 min-w-[200px]">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
              <Input
                placeholder="Search by name or email..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9 bg-zinc-900 border-zinc-800 text-zinc-100 placeholder:text-zinc-500"
              />
            </div>

            {/* Sort dropdown */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className="border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
                >
                  <ArrowUpDown className="h-4 w-4 mr-2" />
                  {sortLabels[sort]}
                  <span className="ml-1 text-zinc-500">({sortDir === 'asc' ? 'A-Z' : 'Z-A'})</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="bg-zinc-900 border-zinc-800">
                <DropdownMenuLabel className="text-zinc-400">Sort by</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={sort} onValueChange={(v) => setSort(v as SortField)}>
                  <DropdownMenuRadioItem
                    value="name"
                    className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                  >
                    Name
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem
                    value="lastLoginAt"
                    className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                  >
                    Last Login
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem
                    value="createdAt"
                    className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                  >
                    Date Created
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator className="bg-zinc-800" />
                <DropdownMenuItem
                  onClick={toggleSortDirection}
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  {sortDir === 'asc' ? 'Sort Descending' : 'Sort Ascending'}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Role filter */}
            <Select value={roleFilter} onValueChange={(v) => setRoleFilter(v as RoleFilter)}>
              <SelectTrigger className="w-[140px] border-zinc-800 bg-zinc-900 text-zinc-300">
                <SelectValue placeholder="All roles" />
              </SelectTrigger>
              <SelectContent className="bg-zinc-900 border-zinc-800">
                <SelectItem
                  value="all"
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  All Users
                </SelectItem>
                <SelectItem
                  value="admin"
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  Admins
                </SelectItem>
                <SelectItem
                  value="standard"
                  className="text-zinc-300 focus:text-zinc-100 focus:bg-zinc-800"
                >
                  Standard
                </SelectItem>
              </SelectContent>
            </Select>

            {/* Projects filter */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  className={`border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100 ${
                    minProjects || maxProjects ? 'border-indigo-500' : ''
                  }`}
                >
                  <Filter className="h-4 w-4 mr-2" />
                  Projects
                  {(minProjects || maxProjects) && (
                    <Badge variant="secondary" className="ml-2 bg-indigo-500/20 text-indigo-300">
                      {minProjects || '0'}-{maxProjects || '*'}
                    </Badge>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="bg-zinc-900 border-zinc-800 p-3 w-[200px]">
                <div className="space-y-3">
                  <div>
                    <label
                      htmlFor="min-projects-filter"
                      className="text-xs text-zinc-500 mb-1 block"
                    >
                      Min Projects
                    </label>
                    <Input
                      id="min-projects-filter"
                      type="number"
                      min="0"
                      value={minProjects}
                      onChange={(e) => setMinProjects(e.target.value)}
                      placeholder="0"
                      className="bg-zinc-800 border-zinc-700 text-zinc-100"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="max-projects-filter"
                      className="text-xs text-zinc-500 mb-1 block"
                    >
                      Max Projects
                    </label>
                    <Input
                      id="max-projects-filter"
                      type="number"
                      min="0"
                      value={maxProjects}
                      onChange={(e) => setMaxProjects(e.target.value)}
                      placeholder="Any"
                      className="bg-zinc-800 border-zinc-700 text-zinc-100"
                    />
                  </div>
                </div>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Clear filters */}
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="icon"
                onClick={clearFilters}
                className="text-zinc-400 hover:text-zinc-100"
                title="Clear all filters"
              >
                <X className="h-4 w-4" />
              </Button>
            )}
          </div>

          {/* Active filters summary */}
          {hasActiveFilters && (
            <div className="flex items-center gap-2 text-sm text-zinc-500">
              <span>Showing {users?.length ?? 0} users</span>
              {search && (
                <Badge variant="outline" className="border-zinc-700 text-zinc-400">
                  Search: {search}
                </Badge>
              )}
              {roleFilter !== 'all' && (
                <Badge variant="outline" className="border-zinc-700 text-zinc-400">
                  {roleFilter === 'admin' ? 'Admins only' : 'Standard only'}
                </Badge>
              )}
              {(minProjects || maxProjects) && (
                <Badge variant="outline" className="border-zinc-700 text-zinc-400">
                  Projects: {minProjects || '0'} - {maxProjects || 'any'}
                </Badge>
              )}
            </div>
          )}
        </div>

        {/* Select all row */}
        {users && users.length > 0 && (
          <div className="flex items-center gap-3 mb-3 px-1 flex-shrink-0">
            <button
              type="button"
              onClick={allSelected ? selectNone : selectAll}
              className="flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              {allSelected ? (
                <CheckSquare className="h-4 w-4 text-amber-500" />
              ) : someSelected ? (
                <Minus className="h-4 w-4 text-amber-500" />
              ) : (
                <Square className="h-4 w-4" />
              )}
              <span>
                {selectedIds.size > 0 ? `${selectedIds.size} selected` : 'Select all other Users'}
              </span>
            </button>
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={selectNone}
                className="text-sm text-zinc-500 hover:text-zinc-300 transition-colors"
              >
                Clear
              </button>
            )}
          </div>
        )}

        {/* User list - scrollable container */}
        <div className="flex-1 overflow-y-auto min-h-0">
          {isLoading ? (
            <div className="space-y-3">
              {[...Array(3)].map((_, i) => (
                <div
                  key={`skeleton-${i}`}
                  className="h-20 bg-zinc-800/50 rounded-lg animate-pulse"
                />
              ))}
            </div>
          ) : error ? (
            <div className="text-center py-8 text-red-400">
              Failed to load users. Please try again.
            </div>
          ) : !users?.length ? (
            <div className="text-center py-8 text-zinc-500">
              {hasActiveFilters
                ? 'No users match your filters.'
                : 'No users found. Create your first user above.'}
            </div>
          ) : (
            <div className="space-y-2">
              {/* Current user section */}
              {currentUserData && (
                <>
                  {renderUserCard(currentUserData, true)}
                  {otherUsers.length > 0 && (
                    <div className="flex items-center gap-3 py-3">
                      <div className="flex-1 h-px bg-zinc-800" />
                      <span className="text-xs text-zinc-600 uppercase tracking-wider">
                        Other Users
                      </span>
                      <div className="flex-1 h-px bg-zinc-800" />
                    </div>
                  )}
                </>
              )}
              {/* Other users */}
              {otherUsers.map((user) => renderUserCard(user, false))}
            </div>
          )}
        </div>

        {/* Floating bulk action bar */}
        {selectedIds.size > 0 && (
          <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 animate-in slide-in-from-bottom-4 fade-in duration-200">
            <div className="flex items-center gap-2 px-4 py-3 bg-zinc-900 border border-zinc-700 rounded-xl shadow-2xl shadow-black/50">
              <span className="text-sm text-zinc-300 font-medium pr-2 border-r border-zinc-700">
                {selectedIds.size} selected
              </span>

              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleBulkAction('makeAdmin')}
                disabled={allSelectedAdmin}
                className="text-zinc-300 hover:text-amber-400 hover:bg-amber-500/10"
              >
                <Shield className="h-4 w-4 mr-1.5" />
                Make Admin
              </Button>

              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleBulkAction('removeAdmin')}
                disabled={allSelectedNonAdmin}
                className="text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800"
              >
                <ShieldOff className="h-4 w-4 mr-1.5" />
                Remove Admin
              </Button>

              <div className="w-px h-6 bg-zinc-700" />

              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleBulkAction('enable')}
                disabled={allSelectedEnabled}
                className="text-zinc-300 hover:text-green-400 hover:bg-green-500/10"
              >
                <UserCheck className="h-4 w-4 mr-1.5" />
                Enable
              </Button>

              <Button
                variant="ghost"
                size="sm"
                onClick={() => handleBulkAction('disable')}
                disabled={allSelectedDisabled}
                className="text-zinc-300 hover:text-red-400 hover:bg-red-500/10"
              >
                <UserX className="h-4 w-4 mr-1.5" />
                Disable
              </Button>

              <Button
                variant="ghost"
                size="sm"
                onClick={openBulkDeleteDialog}
                className="text-zinc-300 hover:text-red-400 hover:bg-red-500/10"
              >
                <Trash2 className="h-4 w-4 mr-1.5" />
                Delete
              </Button>

              <div className="w-px h-6 bg-zinc-700" />

              <Button
                variant="ghost"
                size="sm"
                onClick={selectNone}
                className="text-zinc-400 hover:text-zinc-100"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </div>
        )}

        {/* Delete confirmation dialog */}
        <AlertDialog
          open={!!deleteUsername}
          onOpenChange={(open) => !open && setDeleteUsername(null)}
        >
          <AlertDialogContent
            className="bg-zinc-900 border-zinc-800"
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              setTimeout(() => {
                const btn = document.querySelector<HTMLButtonElement>(
                  '[data-slot="alert-dialog-content"] [data-confirm-delete]',
                )
                btn?.focus()
              }, 0)
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-zinc-100">
                Delete User Permanently?
              </AlertDialogTitle>
              <AlertDialogDescription className="text-zinc-400">
                Are you sure you want to permanently delete{' '}
                <strong className="text-zinc-200">{userToDelete?.name}</strong>
                {userToDelete?.email && <> ({userToDelete.email})</>}? This action cannot be undone
                and will remove all their data.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="border-zinc-700 text-zinc-300 hover:bg-zinc-800">
                Cancel
              </AlertDialogCancel>
              <AlertDialogAction
                data-confirm-delete
                onClick={(e) => {
                  e.preventDefault()
                  setShowDeleteReauthDialog(true)
                }}
                className="bg-red-600 hover:bg-red-700 text-white"
              >
                Delete Permanently
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        <ReauthDialog
          open={showDeleteReauthDialog}
          onOpenChange={(open) => {
            setShowDeleteReauthDialog(open)
            if (!open) setDeleteUsername(null)
          }}
          title="Confirm User Deletion"
          description={`Enter your password to permanently delete ${userToDelete?.name ?? 'this user'}.`}
          actionLabel="Delete Permanently"
          actionVariant="destructive"
          onConfirm={async (password, totpCode, isRecoveryCode) => {
            if (!deleteUsername) return
            await deleteUser.mutateAsync({
              username: deleteUsername,
              permanent: true,
              confirmPassword: password,
              totpCode,
              isRecoveryCode,
            })
          }}
        />

        <ReauthDialog
          open={showAdminReauthDialog}
          onOpenChange={(open) => {
            setShowAdminReauthDialog(open)
            if (!open) setAdminToggleUsername(null)
          }}
          title={userToToggleAdmin?.isSystemAdmin ? 'Confirm Remove Admin' : 'Confirm Make Admin'}
          description={`Enter your password to ${userToToggleAdmin?.isSystemAdmin ? 'remove admin privileges from' : 'grant admin privileges to'} ${userToToggleAdmin?.name ?? 'this user'}.`}
          actionLabel={userToToggleAdmin?.isSystemAdmin ? 'Remove Admin' : 'Make Admin'}
          actionVariant={userToToggleAdmin?.isSystemAdmin ? 'destructive' : 'default'}
          onConfirm={async (password, totpCode, isRecoveryCode) => {
            if (!adminToggleUsername || !userToToggleAdmin) return
            await updateUser.mutateAsync({
              username: adminToggleUsername,
              updates: { isSystemAdmin: !userToToggleAdmin.isSystemAdmin },
              previousUser: userToToggleAdmin,
              confirmPassword: password,
              totpCode,
              isRecoveryCode,
            })
            setShowAdminReauthDialog(false)
            setAdminToggleUsername(null)
          }}
        />

        <ReauthDialog
          open={showActiveReauthDialog}
          onOpenChange={(open) => {
            setShowActiveReauthDialog(open)
            if (!open) setActiveToggleUsername(null)
          }}
          title={userToToggleActive?.isActive ? 'Confirm Disable User' : 'Confirm Enable User'}
          description={`Enter your password to ${userToToggleActive?.isActive ? 'disable' : 'enable'} ${userToToggleActive?.name ?? 'this user'}.`}
          actionLabel={userToToggleActive?.isActive ? 'Disable User' : 'Enable User'}
          actionVariant={userToToggleActive?.isActive ? 'destructive' : 'default'}
          onConfirm={async (password, totpCode, isRecoveryCode) => {
            if (!activeToggleUsername || !userToToggleActive) return
            await updateUser.mutateAsync({
              username: activeToggleUsername,
              updates: { isActive: !userToToggleActive.isActive },
              previousUser: userToToggleActive,
              confirmPassword: password,
              totpCode,
              isRecoveryCode,
            })
            setShowActiveReauthDialog(false)
            setActiveToggleUsername(null)
          }}
        />

        {/* Bulk action confirmation dialog */}
        <AlertDialog open={!!bulkAction} onOpenChange={(open) => !open && setBulkAction(null)}>
          <AlertDialogContent
            className="bg-zinc-900 border-zinc-800"
            onOpenAutoFocus={(e) => {
              e.preventDefault()
              setTimeout(() => {
                const btn = document.querySelector<HTMLButtonElement>(
                  '[data-slot="alert-dialog-content"] [data-confirm-bulk]',
                )
                btn?.focus()
              }, 0)
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle className="text-zinc-100">
                {bulkAction === 'disable' && 'Disable Users'}
                {bulkAction === 'enable' && 'Enable Users'}
                {bulkAction === 'makeAdmin' && 'Grant Super Admin Privileges'}
                {bulkAction === 'removeAdmin' && 'Remove Super Admin Privileges'}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-zinc-400">
                {getBulkActionDescription()}
              </AlertDialogDescription>
              {selectedUsers.length <= 8 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {selectedUsers.map((user) => (
                    <Badge
                      key={user.id}
                      variant="outline"
                      className="border-zinc-700 text-zinc-300"
                    >
                      {user.name}
                    </Badge>
                  ))}
                </div>
              )}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="border-zinc-700 text-zinc-300 hover:bg-zinc-800">
                Cancel
              </AlertDialogCancel>
              <Button
                data-confirm-bulk
                onClick={confirmBulkAction}
                className={
                  bulkAction === 'disable'
                    ? 'bg-red-600 hover:bg-red-700 text-white'
                    : bulkAction === 'makeAdmin'
                      ? 'bg-amber-600 hover:bg-amber-700 text-white'
                      : 'bg-zinc-600 hover:bg-zinc-700 text-white'
                }
              >
                Confirm
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Bulk delete confirmation dialog with credential verification */}
        <Dialog open={bulkDeleteOpen} onOpenChange={(open) => !open && closeBulkDeleteDialog()}>
          <DialogContent className="bg-zinc-900 border-zinc-800 sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-zinc-100 flex items-center gap-2">
                <AlertTriangle className="h-5 w-5 text-red-500" />
                Permanently Delete {selectedIds.size} User{selectedIds.size !== 1 ? 's' : ''}
              </DialogTitle>
              <DialogDescription className="text-zinc-400">
                This action <strong className="text-red-400">cannot be undone</strong>. All user
                data will be permanently removed from the system.
              </DialogDescription>
            </DialogHeader>

            {selectedUsers.length <= 6 && (
              <div className="flex flex-wrap gap-2 py-2">
                {selectedUsers.map((user) => (
                  <Badge
                    key={user.id}
                    variant="outline"
                    className="border-red-500/30 text-red-300 bg-red-500/10"
                  >
                    {user.name}
                  </Badge>
                ))}
              </div>
            )}

            <form
              className="space-y-4 py-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (!bulkPermanentDeleteUsers.isPending && deletePassword) handleBulkDelete()
              }}
            >
              <p className="text-sm text-zinc-400">Enter your password to confirm deletion.</p>

              <div className="space-y-2">
                <Label htmlFor="delete-password" className="text-zinc-300">
                  Your Password
                </Label>
                <div className="relative">
                  <Input
                    id="delete-password"
                    type={showDeletePassword ? 'text' : 'password'}
                    value={deletePassword}
                    onChange={(e) => {
                      setDeletePassword(e.target.value)
                      setDeleteError('')
                    }}
                    placeholder="Enter your password"
                    className="border-zinc-700 bg-zinc-800 text-zinc-100 pr-10"
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="absolute right-0 top-0 h-full px-3 text-zinc-500 hover:text-zinc-300"
                    onClick={() => setShowDeletePassword(!showDeletePassword)}
                  >
                    {showDeletePassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </Button>
                </div>
              </div>

              {deleteError && (
                <p className="text-sm text-red-400 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4" />
                  {deleteError}
                </p>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={closeBulkDeleteDialog}
                  className="text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </Button>
                <LoadingButton
                  type="submit"
                  loading={bulkPermanentDeleteUsers.isPending}
                  loadingText="Deleting..."
                  disabled={!deletePassword}
                  className="bg-red-600 hover:bg-red-700 text-white"
                >
                  Delete Permanently
                </LoadingButton>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* Reset 2FA confirmation dialog */}
        <Dialog open={!!reset2faUsername} onOpenChange={(open) => !open && closeReset2faDialog()}>
          <DialogContent className="bg-zinc-900 border-zinc-800 sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-zinc-100 flex items-center gap-2">
                <ShieldOff className="h-5 w-5 text-amber-500" />
                Reset Two-Factor Authentication
              </DialogTitle>
              <DialogDescription className="text-zinc-400">
                You are about to reset 2FA for{' '}
                <strong className="text-zinc-200">
                  {users?.find((u) => u.username === reset2faUsername)?.name ?? reset2faUsername}
                </strong>
                . This will disable their 2FA and clear all TOTP data.
              </DialogDescription>
            </DialogHeader>

            <form
              className="space-y-4 py-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (
                  !reset2faLoading &&
                  reset2faPassword &&
                  (currentUserData?.totpEnabled ? !!reset2faTotpCode : true)
                )
                  handleReset2fa()
              }}
            >
              <div className="flex items-start gap-3 p-3 bg-amber-900/20 border border-amber-800 rounded-lg">
                <Shield className="h-5 w-5 text-amber-400 flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-medium text-amber-400">Identity Verification Required</p>
                  <p className="text-amber-300/80 mt-1">
                    Enter your password
                    {currentUserData?.totpEnabled ? ' and 2FA code ' : ' '}
                    to authorize this action.
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="reset-2fa-password" className="text-zinc-300">
                  Your Password
                </Label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                  <Input
                    id="reset-2fa-password"
                    type="text"
                    autoComplete="off"
                    value={reset2faPassword}
                    onChange={(e) => {
                      setReset2faPassword(e.target.value)
                      setReset2faError('')
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && reset2faPassword && !reset2faLoading) {
                        if (currentUserData?.totpEnabled) {
                          // Focus the TOTP code input instead
                          document.getElementById('reset-2fa-totp-code')?.focus()
                        } else {
                          e.preventDefault()
                          handleReset2fa()
                        }
                      }
                    }}
                    placeholder="Enter your password"
                    className={`bg-zinc-800 border-zinc-700 text-zinc-100 pl-10 pr-10 ${!showReset2faPassword ? 'password-mask' : ''}`}
                  />
                  <button
                    type="button"
                    onClick={() => setShowReset2faPassword(!showReset2faPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                  >
                    {showReset2faPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              {currentUserData?.totpEnabled && (
                <div className="space-y-2">
                  <Label htmlFor="reset-2fa-totp-code" className="text-zinc-300">
                    Your 2FA Code
                  </Label>
                  <Input
                    id="reset-2fa-totp-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={reset2faTotpCode}
                    onChange={(e) => {
                      setReset2faTotpCode(e.target.value.replace(/\D/g, ''))
                      setReset2faError('')
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        reset2faPassword &&
                        reset2faTotpCode &&
                        !reset2faLoading
                      ) {
                        e.preventDefault()
                        handleReset2fa()
                      }
                    }}
                    placeholder="Enter 6-digit code"
                    className="bg-zinc-800 border-zinc-700 text-zinc-100"
                  />
                </div>
              )}

              {reset2faError && (
                <p className="text-sm text-red-400 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4" />
                  {reset2faError}
                </p>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={closeReset2faDialog}
                  className="text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </Button>
                <LoadingButton
                  type="submit"
                  loading={reset2faLoading}
                  loadingText="Resetting..."
                  disabled={
                    !reset2faPassword || (currentUserData?.totpEnabled ? !reset2faTotpCode : false)
                  }
                  className="bg-amber-600 hover:bg-amber-700 text-white"
                >
                  Reset 2FA
                </LoadingButton>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* Reset Password confirmation dialog */}
        <Dialog open={!!resetPwUsername} onOpenChange={(open) => !open && closeResetPwDialog()}>
          <DialogContent className="bg-zinc-900 border-zinc-800 sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="text-zinc-100 flex items-center gap-2">
                <Lock className="h-5 w-5 text-amber-500" />
                Reset Password
              </DialogTitle>
              <DialogDescription className="text-zinc-400">
                Set a new password for{' '}
                <strong className="text-zinc-200">
                  {users?.find((u) => u.username === resetPwUsername)?.name ?? resetPwUsername}
                </strong>
                . They will be signed out immediately.
              </DialogDescription>
            </DialogHeader>

            <form
              className="space-y-4 py-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (
                  !resetPwLoading &&
                  resetPwNewPassword &&
                  resetPwAdminPassword &&
                  (currentUserData?.totpEnabled ? !!resetPwTotpCode : true) &&
                  passwordRequirements.every((req) => req.test(resetPwNewPassword))
                )
                  handleResetPassword()
              }}
            >
              <div className="flex items-start gap-3 p-3 bg-amber-900/20 border border-amber-800 rounded-lg">
                <Shield className="h-5 w-5 text-amber-400 flex-shrink-0 mt-0.5" />
                <div className="text-sm">
                  <p className="font-medium text-amber-400">Identity Verification Required</p>
                  <p className="text-amber-300/80 mt-1">
                    Enter the new password and your password
                    {currentUserData?.totpEnabled ? ' with 2FA code ' : ' '}
                    to authorize this action.
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <Label htmlFor="reset-pw-new" className="text-zinc-300">
                  New Password{' '}
                  <span className="text-zinc-500">
                    (for{' '}
                    {users?.find((u) => u.username === resetPwUsername)?.name ?? resetPwUsername})
                  </span>
                </Label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                  <Input
                    id="reset-pw-new"
                    type={showResetPwNewPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={resetPwNewPassword}
                    onChange={(e) => {
                      setResetPwNewPassword(e.target.value)
                      setResetPwError('')
                    }}
                    placeholder="Enter new password"
                    className="bg-zinc-800 border-zinc-700 text-zinc-100 pl-10 pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetPwNewPassword(!showResetPwNewPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                  >
                    {showResetPwNewPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
                {/* Password requirements checklist */}
                {resetPwNewPassword && (
                  <div className="space-y-1 pt-1">
                    {passwordRequirements.map((req) => {
                      const met = req.test(resetPwNewPassword)
                      return (
                        <div
                          key={req.label}
                          className={`flex items-center gap-2 text-xs ${met ? 'text-green-400' : 'text-zinc-500'}`}
                        >
                          <Check className={`h-3 w-3 ${met ? 'opacity-100' : 'opacity-30'}`} />
                          <span>{req.label}</span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <Label htmlFor="reset-pw-admin" className="text-zinc-300">
                  Your Password
                </Label>
                <div className="relative">
                  <Lock className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-zinc-500" />
                  <Input
                    id="reset-pw-admin"
                    type={showResetPwAdminPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    value={resetPwAdminPassword}
                    onChange={(e) => {
                      setResetPwAdminPassword(e.target.value)
                      setResetPwError('')
                    }}
                    placeholder="Enter your password"
                    className="bg-zinc-800 border-zinc-700 text-zinc-100 pl-10 pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowResetPwAdminPassword(!showResetPwAdminPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-300"
                  >
                    {showResetPwAdminPassword ? (
                      <EyeOff className="h-4 w-4" />
                    ) : (
                      <Eye className="h-4 w-4" />
                    )}
                  </button>
                </div>
              </div>

              {currentUserData?.totpEnabled && (
                <div className="space-y-2">
                  <Label htmlFor="reset-pw-totp-code" className="text-zinc-300">
                    Your 2FA Code
                  </Label>
                  <Input
                    id="reset-pw-totp-code"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={resetPwTotpCode}
                    onChange={(e) => {
                      setResetPwTotpCode(e.target.value.replace(/\D/g, ''))
                      setResetPwError('')
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key === 'Enter' &&
                        resetPwNewPassword &&
                        resetPwAdminPassword &&
                        resetPwTotpCode &&
                        !resetPwLoading
                      ) {
                        e.preventDefault()
                        handleResetPassword()
                      }
                    }}
                    placeholder="Enter 6-digit code"
                    className="bg-zinc-800 border-zinc-700 text-zinc-100"
                  />
                </div>
              )}

              {resetPwError && (
                <p className="text-sm text-red-400 flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4" />
                  {resetPwError}
                </p>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={closeResetPwDialog}
                  className="text-zinc-300 hover:bg-zinc-800"
                >
                  Cancel
                </Button>
                <LoadingButton
                  type="submit"
                  loading={resetPwLoading}
                  loadingText="Resetting..."
                  disabled={
                    !resetPwNewPassword ||
                    !resetPwAdminPassword ||
                    (currentUserData?.totpEnabled ? !resetPwTotpCode : false) ||
                    !passwordRequirements.every((req) => req.test(resetPwNewPassword))
                  }
                  className="bg-amber-600 hover:bg-amber-700 text-white"
                >
                  Reset Password
                </LoadingButton>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}
