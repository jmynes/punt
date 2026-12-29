/**
 * Undo and redo of ticket links: creating one or several, removing one and
 * changing a link's type. Called by the Ctrl+Z / Ctrl+Y handler
 * (undo-dispatch.ts) with the entry already taken off its stack.
 *
 * Links are not shown from the board store, so nothing changes on screen
 * before the server has answered. The entry moves to the other stack once the
 * step was carried out. If it was not, the entry returns to the stack it came
 * from when trying again could work and is dropped when it never can; a toast
 * says which (undo-failure.ts). The caller holds the undo store's lock until
 * the returned promise settles.
 */

import type { QueryClient } from '@tanstack/react-query'
import { ticketLinkKeys } from '@/hooks/queries/use-ticket-links'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { canRetry, settleFailure, type UndoDirection } from '@/lib/actions/undo-failure'
import { undoRequest } from '@/lib/actions/undo-request'
import { isDemoMode } from '@/lib/demo'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { type LinkAction, type UndoEntry, useUndoStore } from '@/stores/undo-store'
import { LINK_TYPE_LABELS, type LinkType } from '@/types'

const linksPath = (link: LinkAction) =>
  `/api/projects/${link.projectId}/tickets/${link.ticketId}/links`

const describe = (link: LinkAction) =>
  `${link.ticketKey} ${LINK_TYPE_LABELS[link.linkType].toLowerCase()} ${link.targetTicketKey}`

/** The link lists of both ends, and the tickets (they carry link counts). */
function refresh(queryClient: QueryClient | undefined, projectId: string, links: LinkAction[]) {
  if (!queryClient || isDemoMode()) return
  for (const link of links) {
    for (const ticketId of [link.ticketId, link.targetTicketId]) {
      queryClient.invalidateQueries({
        queryKey: ticketLinkKeys.byTicket(link.projectId, ticketId),
      })
    }
  }
  queryClient.invalidateQueries({ queryKey: ticketKeys.byProject(projectId) })
}

/** Remove a link. One that is gone already (removed elsewhere) counts as removed. */
async function removeLink(link: LinkAction): Promise<void> {
  if (isDemoMode()) return
  await undoRequest(`${linksPath(link)}/${link.linkId}`, 'DELETE', {
    failure: 'Failed to remove link',
    goneIsFine: true,
  })
}

/** Create the link again. It gets a new id, which the returned link carries. */
async function createLink(link: LinkAction): Promise<LinkAction> {
  if (isDemoMode()) return link
  const response = await undoRequest(linksPath(link), 'POST', {
    body: { linkType: link.linkType, targetTicketId: link.targetTicketId },
    failure: 'Failed to re-create link',
  })
  const created = (await response?.json()) as { id: string }
  return { ...link, linkId: created.id }
}

async function setLinkType(link: LinkAction, linkType: LinkType): Promise<void> {
  if (isDemoMode()) return
  await undoRequest(`${linksPath(link)}/${link.linkId}`, 'PATCH', {
    body: { linkType },
    failure: 'Failed to change link type',
  })
}

interface Step {
  entry: UndoEntry
  direction: UndoDirection
  /** What could not be done, for the toast of a failure */
  failure: string
  queryClient?: QueryClient
  links: LinkAction[]
  /** The server work; what it resolves to is handed to `done` */
  run: () => Promise<LinkAction>
  /** The step was carried out: leave the entry for the opposite key, and say so */
  done: (link: LinkAction) => void
}

/** One link step: carried out and recorded, or reported and kept/dropped. */
async function step({ entry, direction, failure, queryClient, links, run, done }: Step) {
  try {
    done(await run())
    return true
  } catch (error) {
    const store = useUndoStore.getState()
    settleFailure(error, {
      title: failure,
      direction,
      // Not carried out: it is still the next thing to undo (or redo)
      keep: () => (direction === 'undo' ? store.pushUndo(entry) : store.pushRedo(entry)),
    })
    return false
  } finally {
    refresh(queryClient, entry.projectId, links)
  }
}

/** Run a request for each link; which ones went through, and why the others did not. */
async function each<T>(
  links: LinkAction[],
  run: (link: LinkAction) => Promise<T>,
): Promise<{ done: T[]; failed: LinkAction[]; retryable: LinkAction[]; error: unknown }> {
  const settled = await Promise.allSettled(links.map(run))
  const done: T[] = []
  const failed: LinkAction[] = []
  const retryable: LinkAction[] = []
  let error: unknown
  let retryableError: unknown
  settled.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      done.push(result.value)
      return
    }
    failed.push(links[index])
    error ??= result.reason
    if (canRetry(result.reason)) {
      retryable.push(links[index])
      retryableError ??= result.reason
    }
  })
  return { done, failed, retryable, error: retryableError ?? error }
}

const countOf = (count: number) => `${count} link${count === 1 ? '' : 's'}`

// ─── One link created ────────────────────────────────────────────────────────

export function undoLinkCreate(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkCreate') return Promise.resolve(false)
  const { link } = entry.action
  return step({
    entry,
    direction: 'undo',
    failure: 'Could not undo the link',
    queryClient,
    links: [link],
    run: async () => {
      await removeLink(link)
      return link
    },
    done: () => {
      useUndoStore.getState().pushRedo(entry)
      showUndoRedoToast('error', {
        title: 'Link removed',
        description: describe(link),
        duration: 3000,
      })
    },
  })
}

export function redoLinkCreate(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkCreate') return Promise.resolve(false)
  const { link } = entry.action
  return step({
    entry,
    direction: 'redo',
    failure: 'Could not redo the link',
    queryClient,
    links: [link],
    run: () => createLink(link),
    done: (created) => {
      useUndoStore.getState().pushLinkCreate(entry.projectId, created, true)
      showUndoRedoToast('success', {
        title: 'Link re-created',
        description: describe(link),
        duration: 3000,
      })
    },
  })
}

// ─── Several links created at once ───────────────────────────────────────────

/**
 * Undo creating several links: each is removed on its own. The ones removed
 * go to the redo stack, the ones that could not be (and can be tried again)
 * stay to be undone.
 */
export async function undoBulkLinkCreate(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'bulkLinkCreate') return false
  const { links } = entry.action
  const { done, failed, retryable, error } = await each(links, async (link) => {
    await removeLink(link)
    return link
  })
  const store = useUndoStore.getState()

  if (done.length > 0) {
    store.pushRedo({ ...entry, action: { type: 'bulkLinkCreate', links: done } })
    showUndoRedoToast('error', {
      title: `${countOf(done.length)} removed`,
      description: `Unlinked from ${done[0].ticketKey}`,
      duration: 3000,
    })
  }
  if (failed.length > 0) {
    settleFailure(error, {
      title: `${countOf(failed.length)} could not be removed`,
      direction: 'undo',
      keep: () =>
        store.pushUndo({ ...entry, action: { type: 'bulkLinkCreate', links: retryable } }),
    })
  }
  refresh(queryClient, entry.projectId, links)
  return failed.length === 0
}

/** Redo creating several links; the same split between created and not. */
export async function redoBulkLinkCreate(
  entry: UndoEntry,
  queryClient?: QueryClient,
): Promise<boolean> {
  if (entry.action.type !== 'bulkLinkCreate') return false
  const { links } = entry.action
  const { done, failed, retryable, error } = await each(links, createLink)
  const store = useUndoStore.getState()

  if (done.length > 0) {
    store.pushBulkLinkCreate(entry.projectId, done, true)
    showUndoRedoToast('success', {
      title: `${countOf(done.length)} re-created`,
      description: `Linked to ${done[0].ticketKey}`,
      duration: 3000,
    })
  }
  if (failed.length > 0) {
    settleFailure(error, {
      title: `${countOf(failed.length)} could not be re-created`,
      direction: 'redo',
      keep: () =>
        store.pushRedo({ ...entry, action: { type: 'bulkLinkCreate', links: retryable } }),
    })
  }
  refresh(queryClient, entry.projectId, links)
  return failed.length === 0
}

// ─── A link removed ──────────────────────────────────────────────────────────

export function undoLinkDelete(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkDelete') return Promise.resolve(false)
  const action = entry.action
  return step({
    entry,
    direction: 'undo',
    failure: 'Could not restore the link',
    queryClient,
    links: [action.link],
    run: () => createLink(action.link),
    done: (created) => {
      // Redo removes the link under the id it has now
      useUndoStore.getState().pushRedo({ ...entry, action: { ...action, link: created } })
      showUndoRedoToast('success', {
        title: 'Link restored',
        description: describe(action.link),
        duration: 3000,
      })
    },
  })
}

export function redoLinkDelete(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkDelete') return Promise.resolve(false)
  const { link } = entry.action
  return step({
    entry,
    direction: 'redo',
    failure: 'Could not redo removing the link',
    queryClient,
    links: [link],
    run: async () => {
      await removeLink(link)
      return link
    },
    done: () => {
      useUndoStore.getState().pushLinkDelete(entry.projectId, link, true)
      showUndoRedoToast('error', {
        title: 'Link removed',
        description: describe(link),
        duration: 3000,
      })
    },
  })
}

// ─── A link's type changed ───────────────────────────────────────────────────

export function undoLinkUpdate(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkUpdate') return Promise.resolve(false)
  const { link, oldLinkType } = entry.action
  return step({
    entry,
    direction: 'undo',
    failure: 'Could not undo the link type change',
    queryClient,
    links: [link],
    run: async () => {
      await setLinkType(link, oldLinkType)
      return link
    },
    done: () => {
      useUndoStore.getState().pushRedo(entry)
      showUndoRedoToast('success', {
        title: 'Link type reverted',
        description: `${link.ticketKey}: ${LINK_TYPE_LABELS[oldLinkType]}`,
        duration: 3000,
      })
    },
  })
}

export function redoLinkUpdate(entry: UndoEntry, queryClient?: QueryClient): Promise<boolean> {
  if (entry.action.type !== 'linkUpdate') return Promise.resolve(false)
  const { link, oldLinkType, newLinkType } = entry.action
  return step({
    entry,
    direction: 'redo',
    failure: 'Could not redo the link type change',
    queryClient,
    links: [link],
    run: async () => {
      await setLinkType(link, newLinkType)
      return link
    },
    done: () => {
      useUndoStore.getState().pushLinkUpdate(entry.projectId, link, oldLinkType, newLinkType, true)
      showUndoRedoToast('success', {
        title: 'Link type changed',
        description: `${link.ticketKey}: ${LINK_TYPE_LABELS[newLinkType]}`,
        duration: 3000,
      })
    },
  })
}
