'use client'

import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect } from 'react'
import { availableUserKeys, memberKeys } from '@/hooks/queries/use-members'
import { roleKeys } from '@/hooks/queries/use-roles'
import { getTabId } from '@/hooks/use-realtime'
import {
  type AdminUndoDirection,
  type AdminUndoScope,
  applyAdminAction,
  isActionInScope,
} from '@/lib/admin-undo'
import { isEditableTarget } from '@/lib/keyboard-utils'
import { showToast } from '@/lib/toast'
import { type AdminUndoAction, useAdminUndoStore } from '@/stores/admin-undo-store'

/**
 * One undo or redo at a time, across every page: a second Ctrl+Z while the
 * first one's requests are in flight would apply the next entry against a
 * state the first has not finished changing.
 */
let applying = false

/**
 * Undo and redo for a page that uses the shared admin undo stacks.
 *
 * `handleUndo` applies the most recent entry on the undo stack that is in
 * the page's `scope` (see `isActionInScope`), `handleRedo` the same for the
 * redo stack. Entries out of scope are left on their stack; when none is in
 * scope, nothing happens.
 *
 * A request that fails is reported as an error, never as a success. When the
 * failure may pass on a retry (no connection, a server fault, 401, 429) its
 * entry stays on the stack it came from. When the server refused the action as
 * no longer applicable (any other 4xx: the target is gone, already in that
 * state, not allowed) the entry is removed and the toast says so: put back on
 * top, it would block every older entry of the page until a reload. When the
 * requests of a bulk entry end differently, the entry is split: the part that
 * was applied moves to the other stack, the part to retry stays, the rest goes.
 *
 * User actions (the Users page) need the admin's password to have been
 * confirmed recently. When the server refuses a request for that reason (a
 * 400 that says so in its body), the entry is never removed: it is kept like
 * a failure that may pass on a retry, nothing is reported as an error, and
 * `tryUndo` / `tryRedo` resolve to true: the caller asks for the password and
 * calls again (`useReauthGate` does both). In every other case they resolve to
 * false. `handleUndo` / `handleRedo` are the same without that answer, for
 * pages whose actions need no confirmation.
 *
 * @param scope - What this page can apply; null while that is not known yet
 * @param tabId - Sent as `X-Tab-Id` so the originating tab skips its own SSE echo
 */
export function useAdminUndo(scope: AdminUndoScope | null, tabId?: string) {
  const queryClient = useQueryClient()
  const kind = scope?.kind ?? null
  const scopeId =
    scope?.kind === 'project' ? scope.projectId : scope?.kind === 'user' ? scope.userId : null

  const apply = useCallback(
    async (direction: AdminUndoDirection): Promise<boolean> => {
      const current: AdminUndoScope | null =
        kind === 'users'
          ? { kind }
          : kind === 'project' && scopeId
            ? { kind, projectId: scopeId }
            : kind === 'user' && scopeId
              ? { kind, userId: scopeId }
              : null
      if (!current || applying) return false

      const store = useAdminUndoStore.getState()
      const inScope = (action: AdminUndoAction) => isActionInScope(action, current)
      const action = direction === 'undo' ? store.takeUndo(inScope) : store.takeRedo(inScope)
      if (!action) return false

      applying = true
      try {
        const { applied, failed, removed, message, reauthRequired, projectIds } =
          await applyAdminAction(action, direction, tabId ?? getTabId())

        if (failed) {
          // Keep what failed where it was, so it is neither lost nor shown as done
          if (direction === 'undo') store.restoreFailedUndo(action, applied, failed)
          else store.restoreFailedRedo(action, applied, failed)
        } else if (!applied) {
          // Nothing was applied and nothing is worth a retry: the entry is of no use
          store.removeAction(action)
        } else if (applied !== action) {
          store.replaceAction(action, applied)
        }

        if (applied) {
          if ('users' in applied) {
            queryClient.invalidateQueries({ queryKey: ['admin', 'users'] })
          } else {
            for (const projectId of projectIds) {
              queryClient.invalidateQueries({ queryKey: memberKeys.byProject(projectId) })
              queryClient.invalidateQueries({ queryKey: roleKeys.byProject(projectId) })
              queryClient.invalidateQueries({ queryKey: availableUserKeys.byProject(projectId) })
            }
            // User pages: the user's memberships and the projects they can be added to
            queryClient.invalidateQueries({ queryKey: ['user'] })
            queryClient.invalidateQueries({ queryKey: ['admin', 'user'] })
          }
        }

        // No message: the action only waits for the password to be confirmed
        if (message) {
          if (failed || removed) showToast.error(message)
          else showToast.success(message)
        }
        return reauthRequired
      } finally {
        applying = false
      }
    },
    [queryClient, tabId, kind, scopeId],
  )

  const handleUndo = useCallback(async () => {
    await apply('undo')
  }, [apply])
  const handleRedo = useCallback(async () => {
    await apply('redo')
  }, [apply])
  // The same, resolving to whether a password confirmation is needed first
  const tryUndo = useCallback(() => apply('undo'), [apply])
  const tryRedo = useCallback(() => apply('redo'), [apply])

  return { handleUndo, handleRedo, tryUndo, tryRedo }
}

/**
 * Ctrl/Cmd+Z and Ctrl/Cmd+Y (or Ctrl/Cmd+Shift+Z) for a page with admin undo.
 *
 * While such a page is open the shortcut belongs to the admin stacks alone.
 * The app-wide handler (`KeyboardShortcuts`, mounted by the app layout on
 * every page) undoes ticket changes, and without this it would also run: one
 * Ctrl+Z on a settings page would restore a member and, unseen, revert the
 * last ticket change on a board. The listener runs in the capture phase and
 * stops the event there. Keys typed in a field are left alone (the field's
 * own undo), as the app-wide handler leaves them alone too.
 *
 * @param enabled - Pass false while the page must not react (e.g. the viewer is not an admin)
 */
export function useAdminUndoShortcuts(
  handleUndo: () => unknown,
  handleRedo: () => unknown,
  enabled = true,
) {
  useEffect(() => {
    if (!enabled) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const key = e.key.toLowerCase()
      const isUndo = key === 'z' && !e.shiftKey
      const isRedo = key === 'y' || (key === 'z' && e.shiftKey)
      if (!isUndo && !isRedo) return
      if (isEditableTarget(e)) return

      e.preventDefault()
      e.stopImmediatePropagation()
      if (isUndo) handleUndo()
      else handleRedo()
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [handleUndo, handleRedo, enabled])
}
