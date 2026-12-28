'use client'

import { useCallback } from 'react'
import { useAdminUndo } from '@/hooks/use-admin-undo'
import { isAdminUserChangeInFlight } from '@/lib/admin-user-requests'

/**
 * Undo and redo for the admin Users page (enable/disable, make/remove admin).
 *
 * The page's scope is the user actions on the shared admin undo stacks:
 * entries of the project Members/Roles tabs and of user pages are left for
 * those pages. See `useAdminUndo` for how failures are handled.
 *
 * These changes need the admin's password to have been confirmed recently
 * (see `@/lib/reauth-client`). When the server refuses a request for that
 * reason, the entry is kept like any other failure, nothing is reported as an
 * error, and the returned promise resolves to true: the caller asks for the
 * password and calls again (`useReauthGate` does both).
 *
 * While a change to a user is still on its way to the server, undo and redo do
 * nothing (they resolve to false): see `isAdminUserChangeInFlight`.
 *
 * @param tabId - Sent as `X-Tab-Id` so the originating tab skips its own SSE echo
 * @returns `handleUndo` and `handleRedo`, each applying the most recent user
 *   entry of its stack and resolving to whether a password confirmation is
 *   needed first
 */
export function useAdminUserUndo(tabId: string) {
  const { tryUndo, tryRedo } = useAdminUndo(USERS_SCOPE, tabId)
  // A change that has been sent and not answered has no undo entry yet. Undo
  // pressed now would apply the entry before it, which is not what the admin
  // is looking at: nothing happens until the answer is in.
  const handleUndo = useCallback(
    async () => (isAdminUserChangeInFlight() ? false : tryUndo()),
    [tryUndo],
  )
  const handleRedo = useCallback(
    async () => (isAdminUserChangeInFlight() ? false : tryRedo()),
    [tryRedo],
  )
  return { handleUndo, handleRedo }
}

const USERS_SCOPE = { kind: 'users' } as const
