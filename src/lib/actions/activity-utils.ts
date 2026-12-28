import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import type { ActivityMeta } from '@/stores/undo-store'

/**
 * Delete activity entries for an undone action.
 * Sends the action's undo token to the batch-delete endpoint, which removes
 * the activity entries the original action created. The server deletes what
 * the token names and nothing else, so without a token there is nothing to ask.
 *
 * @param projectKey - The project key (e.g., "PUNT")
 * @param activityMeta - The activity metadata from the undo entry
 */
export async function deleteActivityEntries(
  projectKey: string,
  activityMeta: ActivityMeta,
): Promise<void> {
  const { ticketId, undoToken } = activityMeta

  // Need ticketId for the API endpoint, and the token that names the entries
  if (!ticketId || !undoToken) {
    return
  }

  if (isDemoMode()) return

  try {
    await apiFetch(`/api/projects/${projectKey}/tickets/${ticketId}/activity/batch-delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tab-Id': getTabId(),
      },
      body: JSON.stringify({ undoToken }),
    })
  } catch (error) {
    // Log but don't throw - activity cleanup should never block the undo operation
    console.error('Failed to delete activity entries:', error)
  }
}

/**
 * Extract activity metadata from an API response.
 * Returns the _activity field if present, otherwise undefined.
 */
export function extractActivityMeta(
  response: {
    _activity?: { activityIds?: string[]; groupId?: string | null; undoToken?: string | null }
  },
  ticketId: string,
): ActivityMeta | undefined {
  if (!response._activity) {
    return undefined
  }

  const { activityIds, groupId, undoToken } = response._activity

  // Only return meta if there's something to track
  if ((!activityIds || activityIds.length === 0) && !groupId) {
    return undefined
  }

  return {
    ticketId,
    activityIds: activityIds ?? [],
    groupId: groupId ?? undefined,
    ...(undoToken ? { undoToken } : {}),
  }
}
