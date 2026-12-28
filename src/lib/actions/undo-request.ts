/**
 * One request of an undo or redo step that talks to the API directly (columns
 * and links have no data-provider method).
 *
 * A refused request throws an `HttpError`: the status says whether the entry
 * can be tried again (undo-failure.ts), the message is the server's reason.
 */

import { getTabId } from '@/hooks/use-realtime'
import { apiFetch } from '@/lib/base-path'
import { httpErrorFromResponse } from '@/lib/http-error'

interface UndoRequestOptions {
  body?: unknown
  /** What to say when the server refuses without a reason */
  failure: string
  /**
   * 404 counts as done: for a request that removes something, or changes a
   * ticket that may have been deleted since
   */
  goneIsFine?: boolean
}

/**
 * @returns the response, or null for a 404 that `goneIsFine` let pass
 * @throws HttpError when the server refuses
 */
export async function undoRequest(
  path: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  { body, failure, goneIsFine = false }: UndoRequestOptions,
): Promise<Response | null> {
  const tabId = getTabId()
  const response = await apiFetch(path, {
    method,
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(tabId && { 'X-Tab-Id': tabId }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
  if (response.ok) return response
  if (goneIsFine && response.status === 404) return null
  throw await httpErrorFromResponse(response, failure)
}
