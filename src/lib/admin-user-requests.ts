/**
 * The requests the admin Users page sends to change users (enable/disable,
 * make/remove admin), one PATCH per user. Shared by the bulk actions and by
 * undo/redo.
 *
 * No request carries credentials or any flag about them: the server accepts
 * the change when the admin has confirmed their password recently, and
 * otherwise says `reauthRequired` (see `@/lib/reauth-client`).
 */

import { apiFetch } from '@/lib/base-path'
import { isReauthRequired } from '@/lib/reauth-client'
import type { AdminMembershipChanges } from '@/stores/admin-undo-store'

export type AdminUserPatchResult<U> =
  | { user: U; ok: true; membershipChanges?: AdminMembershipChanges }
  | {
      user: U
      ok: false
      error: string
      /** Refused only because the admin has to confirm their password first */
      reauthRequired: boolean
    }

/**
 * PATCH one user and report the outcome instead of throwing: a rejected
 * request (4xx/5xx) and a network error both count as a failure.
 */
export async function patchAdminUser<U extends { username: string }>(
  user: U,
  body: Record<string, unknown>,
  tabId: string,
): Promise<AdminUserPatchResult<U>> {
  let response: Response
  try {
    response = await apiFetch(`/api/admin/users/${user.username}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
      body: JSON.stringify(body),
    })
  } catch {
    return { user, ok: false, error: 'could not reach the server', reauthRequired: false }
  }

  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = typeof data?.error === 'string' ? data.error : null
    return {
      user,
      ok: false,
      error: error ?? `request failed (${response.status})`,
      reauthRequired: isReauthRequired(data),
    }
  }
  return { user, ok: true, membershipChanges: data?.membershipChanges }
}

/**
 * PATCH several users with the same change, all at once.
 *
 * @returns each user's result (in the order given) and `reauthRequired`: true
 *   when no user was changed because the server wants the admin's password
 *   confirmed first. The caller asks for it and sends the batch again.
 */
export async function patchAdminUsers<U extends { username: string }>(
  users: U[],
  body: Record<string, unknown>,
  tabId: string,
): Promise<{ results: AdminUserPatchResult<U>[]; reauthRequired: boolean }> {
  const results = await Promise.all(users.map((user) => patchAdminUser(user, body, tabId)))
  return {
    results,
    reauthRequired:
      results.length > 0 && results.every((result) => !result.ok && result.reauthRequired),
  }
}
