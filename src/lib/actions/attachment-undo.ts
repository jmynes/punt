/**
 * Removing attachments and putting them back: the drawer's remove buttons, and
 * undo and redo of adding and of removing attachments (Ctrl+Z / Ctrl+Y).
 *
 * An attachment that was removed comes back as itself. The server answers
 * every removal with an undo token (the row it deleted, signed by the server),
 * and putting the attachment back means handing that token back: the client
 * never describes an attachment to restore. Each step that removes keeps the
 * tokens in the entry it leaves for the step that restores.
 *
 * Every function settles when the server work is done and never rejects. The
 * caller holds the undo store's processing lock until then: the entry for the
 * opposite step only exists once the tokens are in.
 */

import type { QueryClient } from '@tanstack/react-query'
import { attachmentKeys } from '@/hooks/queries/use-attachments'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { getTabId } from '@/hooks/use-realtime'
import { failureVerdict, type UndoDirection } from '@/lib/actions/undo-failure'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { isRetryableStatus } from '@/lib/http-error'
import { rawToast, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { type AttachmentAction, type UndoEntry, useUndoStore } from '@/stores/undo-store'

export interface AttachmentStepResult {
  /** The attachments the step was carried out for (removed ones carry their undo token) */
  done: AttachmentAction[]
  /** The attachments it could not be carried out for */
  failed: AttachmentAction[]
  /** Why, in the server's words, when it said */
  error?: string
  /**
   * Whether trying the failed ones again could work: the server did not
   * answer, failed (5xx), wants the user signed in again (401) or is rate
   * limiting (429), as opposed to refusing (any other 4xx, or no token to use).
   */
  retriable: boolean
}

async function errorOf(response: Response): Promise<string | undefined> {
  const body = await response.json().catch(() => null)
  return typeof body?.error === 'string' ? body.error : undefined
}

function refresh(queryClient: QueryClient | undefined, items: AttachmentAction[]): void {
  if (!queryClient) return
  const seen = new Set<string>()
  for (const { projectId, ticketId } of items) {
    if (seen.has(`${projectId}/${ticketId}`)) continue
    seen.add(`${projectId}/${ticketId}`)
    queryClient.invalidateQueries({ queryKey: attachmentKeys.forTicket(projectId, ticketId) })
  }
  for (const projectId of new Set(items.map((item) => item.projectId))) {
    // The attachment count on the board and in the backlog
    queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
  }
}

/**
 * Remove attachments on the server.
 *
 * @returns `done`: the removed attachments, each with the undo token of its
 *          removal (null when the server gave none: it cannot be put back)
 */
export async function removeAttachments(
  items: AttachmentAction[],
  queryClient?: QueryClient,
): Promise<AttachmentStepResult> {
  // Demo mode keeps no attachments: there is nothing to remove or to restore
  if (isDemoMode()) return { done: items, failed: [], retriable: false }

  const result: AttachmentStepResult = { done: [], failed: [], retriable: false }
  const tabId = getTabId()
  for (const item of items) {
    try {
      const response = await apiFetch(
        `/api/projects/${item.projectId}/tickets/${item.ticketId}/attachments/${item.attachment.id}`,
        { method: 'DELETE', headers: { ...(tabId && { 'X-Tab-Id': tabId }) } },
      )
      if (response.ok) {
        const body = await response.json().catch(() => null)
        result.done.push({
          ...item,
          undoToken: typeof body?.undoToken === 'string' ? body.undoToken : null,
        })
      } else if (response.status === 404) {
        // Gone already (removed in another tab): removed, but not by us
        result.done.push({ ...item, undoToken: null })
      } else {
        result.failed.push(item)
        result.error ??= await errorOf(response)
        if (isRetryableStatus(response.status)) result.retriable = true
      }
    } catch (error) {
      console.error('Failed to remove attachment:', error)
      result.failed.push(item)
      result.retriable = true
    }
  }
  refresh(queryClient, items)
  return result
}

/**
 * Put removed attachments back from the undo tokens of their removals: each
 * comes back exactly as it was (same id, date and uploader). One request per
 * ticket, which restores all of that ticket's attachments or none.
 */
export async function restoreAttachments(
  items: AttachmentAction[],
  queryClient?: QueryClient,
): Promise<AttachmentStepResult> {
  if (isDemoMode()) return { done: items, failed: [], retriable: false }

  const result: AttachmentStepResult = { done: [], failed: [], retriable: false }
  const byTicket = new Map<string, AttachmentAction[]>()
  for (const item of items) {
    if (typeof item.undoToken !== 'string') {
      // The server kept nothing to bring it back from
      result.failed.push(item)
      continue
    }
    const key = `${item.projectId}/${item.ticketId}`
    byTicket.set(key, [...(byTicket.get(key) ?? []), item])
  }

  const tabId = getTabId()
  for (const group of byTicket.values()) {
    const [{ projectId, ticketId }] = group
    try {
      const response = await apiFetch(
        `/api/projects/${projectId}/tickets/${ticketId}/attachments/restore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(tabId && { 'X-Tab-Id': tabId }) },
          body: JSON.stringify({ undoTokens: group.map((item) => item.undoToken) }),
        },
      )
      if (response.ok) {
        // A repeat of a restore that already happened is answered the same
        // way. The tokens are spent: the next removal brings new ones.
        result.done.push(...group.map(({ undoToken: _spent, ...item }) => item))
      } else {
        result.failed.push(...group)
        result.error ??= await errorOf(response)
        if (isRetryableStatus(response.status)) result.retriable = true
      }
    } catch (error) {
      console.error('Failed to restore attachments:', error)
      result.failed.push(...group)
      result.retriable = true
    }
  }
  refresh(queryClient, items)
  return result
}

/** What the server kept nothing to restore from is reported with. */
const NO_TOKEN = 'The server kept nothing to bring them back from.'

/**
 * What the toast of a failed step says: the server's reason when it gave one,
 * and whether the same key can try again or the step is gone for good.
 */
function failureText(
  reason: string | undefined,
  retryable: boolean,
  direction: UndoDirection,
): string {
  const verdict = failureVerdict(retryable, direction)
  return reason ? `${reason.replace(/[.\s]+$/, '')}. ${verdict}` : verdict
}

/** `"a.png"` for one attachment, `3 files` for several. */
function describe(items: AttachmentAction[]): string {
  return items.length === 1 ? `"${items[0].attachment.originalName}"` : `${items.length} files`
}

function countOf(items: AttachmentAction[], verb: string): string {
  return items.length === 1 ? `Attachment ${verb}` : `${items.length} attachments ${verb}`
}

let lastToastId: string | number | undefined

/** Report a finished step, replacing the report of the attachment step before it. */
function announce(kind: 'success' | 'error', title: string, description: string): void {
  if (lastToastId !== undefined) rawToast.dismiss(lastToastId)
  lastToastId = showUndoRedoToast(kind, { title, description, duration: 3000 })
}

/**
 * Remove attachments because the user asked to (the drawer's remove buttons),
 * and leave the undo entry that puts them back.
 *
 * The entry is made of the tokens the server answers with, so it only exists
 * once the server has answered. The undo/redo lock is held until then: a
 * Ctrl+Z pressed in between must not run, it would undo whatever came before.
 *
 * @returns what was removed and what was not; the caller shows the latter again
 */
export async function deleteAttachments(
  projectId: string,
  items: AttachmentAction[],
  queryClient?: QueryClient,
): Promise<AttachmentStepResult> {
  if (items.length === 0) return { done: [], failed: [], retriable: false }

  const holdsLock = useUndoStore.getState().tryStartProcessing()
  try {
    const result = await removeAttachments(items, queryClient)
    const { done, failed, error } = result

    if (done.length > 0) {
      showUndoRedoToast('error', {
        title: done.length === 1 ? 'Attachment deleted' : `${done.length} attachments removed`,
        description:
          done.length === 1 ? `${describe(done)} from ${done[0].ticketKey}` : done[0].ticketKey,
      })
      useUndoStore.getState().pushAttachmentDelete(projectId, done)
    }
    if (failed.length > 0) {
      showToast.error(
        failed.length === 1
          ? 'Failed to remove attachment'
          : `${failed.length} attachments could not be removed`,
        { description: error },
      )
    }
    return result
  } finally {
    if (holdsLock) useUndoStore.getState().setProcessing(false)
  }
}

/**
 * Undo adding attachments: remove them, and keep the tokens of the removals
 * for redo.
 *
 * @param entry The attachmentAdd entry, already taken off the undo stack
 */
export async function undoAttachmentAdd(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<void> {
  if (entry.action.type !== 'attachmentAdd') return
  const { done, failed, error, retriable } = await removeAttachments(
    entry.action.attachments,
    queryClient,
  )

  if (done.length > 0) {
    // Redo puts them back from the tokens
    useUndoStore
      .getState()
      .pushRedo({ ...entry, action: { type: 'attachmentAdd', attachments: done } })
    announce('error', countOf(done, 'removed'), `${describe(done)} from ${done[0].ticketKey}`)
  }
  if (failed.length > 0) {
    showToast.error('Failed to undo attachment add', {
      description: failureText(error, retriable, 'undo'),
    })
    if (retriable) {
      // Still attached, so adding them is still the action to undo
      useUndoStore
        .getState()
        .pushUndo({ ...entry, action: { type: 'attachmentAdd', attachments: failed } })
    }
  }
}

/**
 * Redo adding attachments: put them back as they were when the add was undone.
 *
 * @param entry The attachmentAdd entry, already taken off the redo stack
 */
export async function redoAttachmentAdd(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<void> {
  if (entry.action.type !== 'attachmentAdd') return
  const { done, failed, error, retriable } = await restoreAttachments(
    entry.action.attachments,
    queryClient,
  )

  if (done.length > 0) {
    useUndoStore.getState().pushAttachmentAdd(entry.projectId, done, true)
    announce('success', countOf(done, 're-added'), `${describe(done)} to ${done[0].ticketKey}`)
  }
  if (failed.length > 0) {
    showToast.error(
      failed.length === 1
        ? 'Attachment could not be re-added'
        : `${failed.length} attachments could not be re-added`,
      { description: failureText(error ?? (retriable ? undefined : NO_TOKEN), retriable, 'redo') },
    )
    if (retriable) {
      // Nothing was added: adding them is still the action to redo
      useUndoStore
        .getState()
        .pushRedo({ ...entry, action: { type: 'attachmentAdd', attachments: failed } })
    }
  }
}

/**
 * Undo removing attachments: put them back exactly as they were (same id,
 * date and uploader), from the tokens of their removals.
 *
 * @param entry The attachmentDelete entry, already taken off the undo stack
 */
export async function undoAttachmentDelete(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<void> {
  if (entry.action.type !== 'attachmentDelete') return
  const { done, failed, error, retriable } = await restoreAttachments(
    entry.action.attachments,
    queryClient,
  )

  if (done.length > 0) {
    // Redo removes them again
    useUndoStore
      .getState()
      .pushRedo({ ...entry, action: { type: 'attachmentDelete', attachments: done } })
    announce('success', countOf(done, 'restored'), `${describe(done)} to ${done[0].ticketKey}`)
  }
  if (failed.length > 0) {
    showToast.error(
      failed.length === 1
        ? 'Attachment could not be restored'
        : `${failed.length} attachments could not be restored`,
      { description: failureText(error ?? (retriable ? undefined : NO_TOKEN), retriable, 'undo') },
    )
    if (retriable) {
      // Still removed, and the removal is still the action to undo
      useUndoStore
        .getState()
        .pushUndo({ ...entry, action: { type: 'attachmentDelete', attachments: failed } })
    }
  }
}

/**
 * Redo removing attachments: remove them again, and keep the fresh tokens
 * for the next undo.
 *
 * @param entry The attachmentDelete entry, already taken off the redo stack
 */
export async function redoAttachmentDelete(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<void> {
  if (entry.action.type !== 'attachmentDelete') return
  const { done, failed, error, retriable } = await removeAttachments(
    entry.action.attachments,
    queryClient,
  )

  if (done.length > 0) {
    useUndoStore.getState().pushAttachmentDelete(entry.projectId, done, true)
    announce('error', countOf(done, 'deleted'), `${describe(done)} from ${done[0].ticketKey}`)
  }
  if (failed.length > 0) {
    showToast.error('Failed to redo attachment delete', {
      description: failureText(error, retriable, 'redo'),
    })
    if (retriable) {
      // Still attached, so removing them is still the action to redo
      useUndoStore
        .getState()
        .pushRedo({ ...entry, action: { type: 'attachmentDelete', attachments: failed } })
    }
  }
}
