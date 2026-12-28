/**
 * Project data kept in the browser.
 *
 * The board store persists every visited project's columns and tickets to
 * localStorage (`punt-board-storage`), and the backlog store persists each
 * project's manual ticket order (`punt-backlog-config`). That data must not
 * outlive the access it was fetched under:
 *
 *   - `pruneProjectCaches()` runs whenever the user's project list is loaded
 *     (see `useProjects`) and drops projects that are no longer in it: the
 *     user was removed, or the project was deleted.
 *   - `clearProjectCaches()` runs on sign-out (see `session-expiry.ts`) and
 *     when the login page opens, which every way out of a session leads to.
 *
 * Client-only.
 */

import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'

/** Ids of the projects that have something cached. */
function cachedProjectIds(): string[] {
  return [
    ...new Set([
      ...Object.keys(useBoardStore.getState().projects),
      ...Object.keys(useBoardStore.getState().searchQueries),
      ...Object.keys(useBacklogStore.getState().backlogOrder),
    ]),
  ]
}

function removeProjectCaches(projectIds: string[]): void {
  if (projectIds.length === 0) return
  useBoardStore.getState().removeProjects(projectIds)
  for (const projectId of projectIds) {
    useBacklogStore.getState().clearBacklogOrder(projectId)
  }
}

/**
 * Drop the cached data of every project that is not in `visibleProjectIds`
 * (the ids of the user's current project list, as the server gave it).
 * Returns the ids that were dropped.
 *
 * Does nothing until the board store has loaded from localStorage: pruning
 * before that would miss what hydration is about to bring back.
 */
export function pruneProjectCaches(visibleProjectIds: readonly string[]): string[] {
  if (!useBoardStore.getState()._hasHydrated) return []
  const visible = new Set(visibleProjectIds)
  const gone = cachedProjectIds().filter((projectId) => !visible.has(projectId))
  removeProjectCaches(gone)
  return gone
}

/** Drop all cached project data: nobody is signed in to see it. */
export function clearProjectCaches(): void {
  removeProjectCaches(cachedProjectIds())
}
