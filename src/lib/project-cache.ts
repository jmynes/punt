/**
 * Project data kept in the browser.
 *
 * Persisted: the board store keeps every visited project's columns and
 * tickets in localStorage (`punt-board-storage`), and the backlog store keeps
 * each project's manual ticket order (`punt-backlog-config`).
 *
 * In memory, until the page is reloaded: React Query results (tickets,
 * members, sprints, ...), the ticket undo/redo stacks and the admin (member)
 * undo/redo stacks.
 *
 * None of it may outlive the access it was fetched under:
 *
 *   - `pruneProjectCaches()` runs whenever the user's project list is loaded
 *     (see `useProjects`) and drops projects that are no longer in it: the
 *     user was removed, or the project was deleted.
 *   - `forgetProjects()` runs when this tab deletes a project (see
 *     `useDeleteProject`), without waiting for the next list.
 *   - `clearProjectCaches()` runs on sign-out (see `session-expiry.ts`) and
 *     when the login page opens, which every way out of a session leads to.
 *     (Sign-out also reloads the page, which empties what is in memory.)
 *
 * Client-only.
 */

import type { QueryClient } from '@tanstack/react-query'
import { useAdminUndoStore } from '@/stores/admin-undo-store'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'

/** A project as the caches know it: by id, and by key where a page asked by key. */
export interface ProjectRef {
  id: string
  key?: string | null
}

/**
 * The projects of the last settled project list, to tell which ones a new
 * list no longer has. In memory only, like the data it guards.
 */
let knownProjects = new Map<string, ProjectRef>()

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
 * True when `value` names one of `projects`. Pages use the project id once
 * the project list has loaded and the key from the URL (in whatever case it
 * was typed) before that, so query keys and undo entries can hold either.
 */
function namesProject(value: unknown, ids: Set<string>, keys: Set<string>): boolean {
  return typeof value === 'string' && (ids.has(value) || keys.has(value.toLowerCase()))
}

/**
 * Forget everything this tab holds about `projects`: the persisted board and
 * backlog data, their ticket and member undo/redo entries, and (when
 * `queryClient` is given) their React Query results.
 */
export function forgetProjects(projects: readonly ProjectRef[], queryClient?: QueryClient): void {
  if (projects.length === 0) return
  const ids = new Set(projects.map((project) => project.id))
  const keys = new Set(
    projects.flatMap((project) => (project.key ? [project.key.toLowerCase()] : [])),
  )
  const gone = (value: unknown) => namesProject(value, ids, keys)

  removeProjectCaches([...ids])

  // An undo entry of a project that is gone can only fail, or worse, bring
  // back data the user may no longer see
  const undo = useUndoStore.getState()
  if ([...undo.undoStack, ...undo.redoStack].some((entry) => gone(entry.projectId))) {
    useUndoStore.setState({
      undoStack: undo.undoStack.filter((entry) => !gone(entry.projectId)),
      redoStack: undo.redoStack.filter((entry) => !gone(entry.projectId)),
    })
  }
  useAdminUndoStore.getState().removeProjectActions(gone)

  // Every query key that names the project: ['tickets', 'project', id],
  // ['projects', id], ['comments', id, ticketId], ['repository', key], ...
  // The first element is the kind of data, never a project. A project whose
  // key equals a word used inside the keys ("PROJECT", "SETTINGS") also
  // matches unrelated queries; those are simply fetched again.
  queryClient?.removeQueries({
    predicate: (query) => query.queryKey.slice(1).some(gone),
  })
}

/**
 * Drop what is cached for every project that is not in `visibleProjects` (the
 * user's current project list, as the server gave it): the persisted data of
 * any project that is not listed, and the in-memory data of the projects that
 * were in the previous list. Returns the ids that were dropped.
 *
 * Does nothing until the board store has loaded from localStorage: pruning
 * before that would miss what hydration is about to bring back.
 */
export function pruneProjectCaches(
  visibleProjects: readonly ProjectRef[],
  queryClient?: QueryClient,
): string[] {
  if (!useBoardStore.getState()._hasHydrated) return []
  const visible = new Set(visibleProjects.map((project) => project.id))
  const gone = new Map<string, ProjectRef>()
  for (const id of cachedProjectIds()) {
    if (!visible.has(id)) gone.set(id, { id })
  }
  for (const [id, project] of knownProjects) {
    if (!visible.has(id)) gone.set(id, project)
  }
  knownProjects = new Map(visibleProjects.map((project) => [project.id, project]))

  forgetProjects([...gone.values()], queryClient)
  return [...gone.keys()]
}

/** Drop all cached project data: nobody is signed in to see it. */
export function clearProjectCaches(): void {
  removeProjectCaches(cachedProjectIds())
  knownProjects = new Map()
}
