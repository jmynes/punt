/**
 * Client side of re-authentication (see `@/lib/reauth` for the server side).
 *
 * Some actions need the user to confirm their password first. The server
 * decides: a request that needs a confirmation it does not have is answered
 * with `{ reauthRequired: true }`. The client then asks for the password, has
 * it confirmed once with `confirmReauth()`, and repeats the request. The
 * confirmation is remembered by the server for a few minutes (in an HTTP-only
 * cookie), so a batch of such requests needs one prompt. The password itself
 * is never kept.
 */

import { apiFetch } from '@/lib/base-path'
import type { ReauthPurpose } from '@/lib/reauth'

export interface ReauthConfirmation {
  password: string
  totpCode?: string
  isRecoveryCode?: boolean
}

/** Whether an error body says "confirm your password first". */
export function isReauthRequired(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { reauthRequired?: unknown }).reauthRequired === true
  )
}

/**
 * Confirm the user's password (and second factor) for a kind of action.
 * Resolves once the server has accepted it; rejects with the server's message
 * (wrong password, wrong code, too many attempts) otherwise.
 */
export async function confirmReauth(
  purpose: ReauthPurpose,
  confirmation: ReauthConfirmation,
): Promise<void> {
  const response = await apiFetch('/api/me/reauth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose, ...confirmation }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(
      typeof data?.error === 'string' ? data.error : 'Failed to confirm your password',
    )
  }
}
