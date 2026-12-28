'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useCallback } from 'react'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import {
  type AdminMembershipChanges,
  getUndoMembershipOptions,
  splitUserAction,
  type UserSnapshot,
  type UserUndoAction,
  useAdminUndoStore,
  withRedoneMembershipChanges,
} from '@/stores/admin-undo-store'

type Direction = 'undo' | 'redo'

interface Step {
  /** The user fields the request sets */
  updates: { isSystemAdmin?: boolean; isActive?: boolean }
  /** Start of the success toast, e.g. "Re-enabled" in "Re-enabled 2 users" */
  verb: string
}

/** What undoing and redoing each kind of user action sends, and how it is reported. */
const STEPS: Record<UserUndoAction['type'], Record<Direction, Step>> = {
  userDisable: {
    undo: { updates: { isActive: true }, verb: 'Re-enabled' },
    redo: { updates: { isActive: false }, verb: 'Re-disabled' },
  },
  userEnable: {
    undo: { updates: { isActive: false }, verb: 'Re-disabled' },
    redo: { updates: { isActive: true }, verb: 'Re-enabled' },
  },
  userMakeAdmin: {
    undo: { updates: { isSystemAdmin: false }, verb: 'Removed admin from' },
    redo: { updates: { isSystemAdmin: true }, verb: 'Re-granted admin to' },
  },
  userRemoveAdmin: {
    undo: { updates: { isSystemAdmin: true }, verb: 'Restored admin to' },
    redo: { updates: { isSystemAdmin: false }, verb: 'Re-removed admin from' },
  },
}

type PatchResult =
  | { user: UserSnapshot; ok: true; membershipChanges?: AdminMembershipChanges }
  | { user: UserSnapshot; ok: false; error: string }

/**
 * PATCH one user and report the outcome instead of throwing: a rejected
 * request (4xx/5xx) and a network error both count as a failure.
 */
async function patchUser(
  user: UserSnapshot,
  body: Record<string, unknown>,
  tabId: string,
): Promise<PatchResult> {
  let response: Response
  try {
    response = await apiFetch(`/api/admin/users/${user.username}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
      body: JSON.stringify(body),
    })
  } catch {
    return { user, ok: false, error: 'could not reach the server' }
  }

  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = typeof data?.error === 'string' ? data.error : null
    return { user, ok: false, error: error ?? `request failed (${response.status})` }
  }
  return { user, ok: true, membershipChanges: data?.membershipChanges }
}

/**
 * Undo and redo for the admin Users page (enable/disable, make/remove admin).
 *
 * A request that fails is reported as an error, never as a success, and its
 * entry stays on the stack it came from so the user can retry. When only some
 * users of a bulk entry fail, the entry is split: the users that were changed
 * move to the other stack, the rest stay.
 *
 * @param tabId - Sent as `X-Tab-Id` so the originating tab skips its own SSE echo
 * @returns `handleUndo` and `handleRedo`, each applying the top entry of its stack
 */
export function useAdminUserUndo(tabId: string) {
  const queryClient = useQueryClient()

  const apply = useCallback(
    async (direction: Direction) => {
      const store = useAdminUndoStore.getState()
      const action = direction === 'undo' ? store.undo() : store.redo()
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

      const { updates, verb } = STEPS[action.type][direction]
      const results = await Promise.all(
        action.users.map((user) =>
          patchUser(
            user,
            {
              ...updates,
              skipReauth: true,
              // Undoing "Make admin" also restores the project memberships the
              // promotion created or changed; undoing "Remove admin" restores
              // the flag only
              ...(direction === 'undo' && getUndoMembershipOptions(action, user)),
            },
            tabId,
          ),
        ),
      )

      const failures = results.filter((result) => !result.ok)
      const split = splitUserAction(action, new Set(failures.map((result) => result.user.id)))

      // Redoing "Make admin" creates new memberships: record them on the
      // action so the next undo removes these, not the ones from the first run
      let applied = split.applied
      if (direction === 'redo' && applied?.type === 'userMakeAdmin') {
        applied = withRedoneMembershipChanges(
          applied,
          results.flatMap((result) => (result.ok ? [result.membershipChanges] : [])),
        )
      }

      if (split.failed) {
        // Keep what failed where it was, so it is neither lost nor shown as done
        if (direction === 'undo') store.restoreFailedUndo(action, applied, split.failed)
        else store.restoreFailedRedo(action, applied, split.failed)
      } else if (applied && applied !== action) {
        store.replaceUndoAction(action, applied)
      }

      if (applied) queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })

      const total = action.users.length
      const firstFailure = failures.find((result) => !result.ok)
      if (firstFailure && !firstFailure.ok) {
        const scope = total === 1 ? '' : ` for ${failures.length} of ${total} users`
        showToast.error(`Failed to ${direction}${scope}: ${firstFailure.error}`)
        return
      }

      const hint = direction === 'undo' ? 'Ctrl+Y to redo' : 'Ctrl+Z to undo'
      showToast.success(`${verb} ${total} user${total !== 1 ? 's' : ''} (${hint})`)
    },
    [queryClient, tabId],
  )

  const handleUndo = useCallback(() => apply('undo'), [apply])
  const handleRedo = useCallback(() => apply('redo'), [apply])

  return { handleUndo, handleRedo }
}
