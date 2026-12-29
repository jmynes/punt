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
import { isReauthRequired, type ReauthConfirmation } from '@/lib/reauth-client'
import type { AdminMembershipChanges } from '@/stores/admin-undo-store'

/** Changes to users that this tab has sent and the server has not answered yet. */
let changesInFlight = 0

/**
 * Whether a change to a user is on its way. Its undo entry is only recorded
 * when the answer arrives, so until then "undo" would undo the entry before
 * it: the Users page ignores Ctrl+Z / Ctrl+Y meanwhile (`useAdminUserUndo`).
 */
export function isAdminUserChangeInFlight(): boolean {
  return changesInFlight > 0
}

/**
 * Run a request that changes a user, counted as on its way until it settles
 * (whether it succeeds, is refused or fails).
 */
export async function trackAdminUserChange<T>(send: () => Promise<T>): Promise<T> {
  changesInFlight++
  try {
    return await send()
  } finally {
    changesInFlight--
  }
}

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
  return trackAdminUserChange(async () => {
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
  })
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

/** What became of one user of a bulk permanent delete. */
export type AdminUserDeleteResult =
  | { username: string; deleted: true; id: string }
  | { username: string; deleted: false; error: string }

/**
 * Permanently delete several users with ONE request, confirmed once with the
 * admin's password and, for an admin with two-factor authentication, one code.
 *
 * A code confirms a single request, so a request per user (as the single
 * delete sends) could never delete a second user with it. No grant stands in
 * for the credentials here: they travel in this request and are checked for it.
 *
 * @returns each user's outcome, in the order given: the server deletes the
 *   ones it can and says why it refused the others (the last system admin, the
 *   only owner of a project)
 * @throws with the server's message when the request as a whole was refused
 *   (wrong password, wrong or missing code, too many attempts)
 */
export async function deleteAdminUsers(
  usernames: string[],
  confirmation: ReauthConfirmation,
  tabId: string,
): Promise<AdminUserDeleteResult[]> {
  const response = await apiFetch('/api/admin/users', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', 'X-Tab-Id': tabId },
    body: JSON.stringify({
      usernames,
      confirmPassword: confirmation.password,
      totpCode: confirmation.totpCode,
      isRecoveryCode: confirmation.isRecoveryCode,
    }),
  })
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : 'Failed to delete users')
  }
  return Array.isArray(data?.results) ? data.results : []
}
