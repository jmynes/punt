'use client'

import { useAdminUndo } from '@/hooks/use-admin-undo'

/**
 * Undo and redo for the admin Users page (enable/disable, make/remove admin).
 *
 * The page's scope is the user actions on the shared admin undo stacks:
 * entries of the project Members/Roles tabs and of user pages are left for
 * those pages. See `useAdminUndo` for how failures are handled.
 *
 * @param tabId - Sent as `X-Tab-Id` so the originating tab skips its own SSE echo
 * @returns `handleUndo` and `handleRedo`, each applying the most recent user entry of its stack
 */
export function useAdminUserUndo(tabId: string) {
  return useAdminUndo(USERS_SCOPE, tabId)
}

const USERS_SCOPE = { kind: 'users' } as const
