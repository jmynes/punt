/**
 * Show what the server has stored, after an undo or redo that it did not
 * carry out (or carried out in part).
 *
 * Invalidating the queries is not enough. The board is a copy that follows a
 * query only when the query's data changes, and a failed step changed the
 * board and not the server: the refetch answers with what the query holds
 * already, nothing is seen to change, and the board would go on showing the
 * step that failed. So the fetched data is put on the board here, whether it
 * is new to the query or not.
 */

import type { QueryClient } from '@tanstack/react-query'
import { columnKeys, syncColumnsToBoard, ticketKeys } from '@/hooks/queries/use-tickets'
import { isDemoMode } from '@/lib/demo'
import { useBoardStore } from '@/stores/board-store'
import type { Column, TicketWithRelations } from '@/types'

/**
 * Fetch the project's tickets again (and its columns, when the step changed
 * columns) and show them. Resolves when the board shows them.
 *
 * Nothing is shown when the fetch fails: the query then still holds an older
 * answer, which may be older than what the board shows.
 */
export async function showStoredBoard(
  queryClient: QueryClient | undefined,
  projectId: string,
  { columns = false }: { columns?: boolean } = {},
): Promise<void> {
  // Demo mode has no server: its steps write the stored data themselves
  if (!queryClient || isDemoMode()) return
  const since = Date.now()
  const columnsKey = columnKeys.byProject(projectId)
  const ticketsKey = ticketKeys.byProject(projectId)

  // Fetches the queries a page is showing, and marks the others out of date
  await Promise.all([
    ...(columns ? [queryClient.invalidateQueries({ queryKey: columnsKey })] : []),
    queryClient.invalidateQueries({ queryKey: ticketsKey }),
  ]).catch(() => {})

  /** The data of a query, when it was fetched just now. */
  const fetched = <T>(queryKey: readonly unknown[]): T | undefined => {
    const state = queryClient.getQueryState<T>(queryKey)
    return state?.status === 'success' && state.dataUpdatedAt >= since ? state.data : undefined
  }
  // Columns first: the tickets are put into the columns the board has
  const storedColumns = columns ? fetched<Column[]>(columnsKey) : undefined
  if (storedColumns) syncColumnsToBoard(projectId, storedColumns)
  const storedTickets = fetched<TicketWithRelations[]>(ticketsKey)
  if (storedTickets) useBoardStore.getState().syncTicketsFromAPI(projectId, storedTickets)
}
