import type { Query, QueryClient } from '@tanstack/react-query'

/**
 * Finding the cached queries that show a given user.
 *
 * Member lists, assignee pickers, tickets, comments and activity entries all
 * embed a copy of the user (`{ id, name, avatar, ... }`). When somebody's name
 * or avatar changes, those copies are out of date, but only in the queries
 * that contain that user: a tab that has visited ten projects should not
 * refetch all of them because a member of one changed their avatar.
 *
 * The queries are found by their data, not by a list of query keys, so a query
 * added later is covered without being registered anywhere. Ids are cuids,
 * unique across every kind of record, so an object whose `id` is the user's id
 * is that user.
 */

// Deep enough for the caches there are (infinite query > page > entry >
// ticket > watcher is five levels); a bound in case data ever nests itself.
const MAX_DEPTH = 10

/** True when `data` contains an object whose `id` is `userId`, at any depth. */
export function mentionsUser(data: unknown, userId: string, depth = 0): boolean {
  if (data === null || typeof data !== 'object' || depth > MAX_DEPTH) return false
  if (Array.isArray(data)) {
    return data.some((item) => mentionsUser(item, userId, depth + 1))
  }
  const record = data as Record<string, unknown>
  if (record.id === userId) return true
  for (const value of Object.values(record)) {
    if (value !== null && typeof value === 'object' && mentionsUser(value, userId, depth + 1)) {
      return true
    }
  }
  return false
}

/**
 * The admin user list and user detail (`['admin', 'users', ...]`) are patched
 * in place by `useRealtimeUsers` with the fields the event carries, so they
 * are not fetched again.
 */
function isPatchedInPlace(query: Query): boolean {
  return query.queryKey[0] === 'admin' && query.queryKey[1] === 'users'
}

/**
 * Mark every cached query that shows the user as stale. The ones on screen
 * are refetched now, the others the next time they are used.
 */
export function invalidateQueriesShowingUser(queryClient: QueryClient, userId: string) {
  return queryClient.invalidateQueries({
    predicate: (query) => !isPatchedInPlace(query) && mentionsUser(query.state.data, userId),
  })
}
