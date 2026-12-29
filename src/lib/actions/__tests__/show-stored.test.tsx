/**
 * After an undo or redo the server did not carry out, the board shows what is
 * stored (PUNT-468 #1).
 *
 * The board is a copy that follows the tickets query only when the query's
 * data changes. A failed undo changed the board and not the server, so the
 * refetch answers with exactly what the query holds already: with the real
 * hooks and a real query client, as here, nothing reaches the board unless the
 * step puts the fetched data on it itself.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn() },
  rawToast: { dismiss: vi.fn() },
  getEffectiveDuration: (n: number) => n,
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn(() => 'toast-1') }))

import { useColumnsByProject, useTicketsByProject } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { getDataProvider } from '@/lib/data-provider'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import { showStoredBoard } from '../show-stored'
import { runRedo, runUndo } from '../undo-dispatch'

const P = 'p1'
const SPRINT = 'sprint-1'

/** What the server has: fresh objects on every fetch, as an API answer is. */
const stored = {
  columns: () => [
    { id: 'todo', name: 'To Do', icon: null, color: null, order: 0, projectId: P, tickets: [] },
    { id: 'doing', name: 'Doing', icon: null, color: null, order: 1, projectId: P, tickets: [] },
  ],
  tickets: () => [
    createMockTicket({ id: 'a', number: 1, columnId: 'doing', order: 0, projectId: P }),
    createMockTicket({ id: 'b', number: 2, columnId: 'todo', order: 1, projectId: P }),
    createMockTicket({
      id: 'c',
      number: 3,
      columnId: 'todo',
      order: 2,
      projectId: P,
      sprintId: SPRINT,
      priority: 'high',
    }),
  ],
}

let queryClient: QueryClient
let provider: Record<string, ReturnType<typeof vi.fn>>

const shown = () =>
  Object.fromEntries(
    useBoardStore
      .getState()
      .getColumns(P)
      .map((column) => [column.name, column.tickets.map((t) => t.id)]),
  )
const ticket = (id: string) =>
  useBoardStore
    .getState()
    .getColumns(P)
    .flatMap((column) => column.tickets)
    .find((t) => t.id === id)
const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  return { undo: undoStack.map((e) => e.action.type), redo: redoStack.map((e) => e.action.type) }
}

/** The page: both queries mounted, the board filled from them. */
async function openBoard() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  renderHook(
    () => {
      useColumnsByProject(P)
      useTicketsByProject(P)
    },
    { wrapper },
  )
  await waitFor(() => expect(shown()).toEqual({ 'To Do': ['b', 'c'], Doing: ['a'] }))
}

beforeEach(async () => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  provider = {
    getColumnsWithTickets: vi.fn(async () => stored.columns()),
    getTickets: vi.fn(async () => stored.tickets()),
    // The server is down for every change
    updateTicket: vi.fn(async () => {
      throw new HttpError(500, 'Internal server error')
    }),
  }
  vi.mocked(getDataProvider).mockReturnValue(provider as never)
  vi.mocked(apiFetch).mockResolvedValue(
    new Response(JSON.stringify({ error: 'Internal server error' }), { status: 500 }),
  )
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  useBoardStore.setState({ projects: {}, _hasHydrated: true })
  await openBoard()
})

describe('an undo the server did not carry out', () => {
  it('of a move: the card is shown where it is stored', async () => {
    // a was moved from To Do to Doing, and that was saved
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'a', fromColumnId: 'todo', toColumnId: 'doing' }], 'To Do', 'Doing')

    await runUndo(queryClient)

    expect(showToast.error).toHaveBeenCalledWith('Could not undo the move', expect.anything())
    expect(shown()).toEqual({ 'To Do': ['b', 'c'], Doing: ['a'] })
    expect(stacks()).toEqual({ undo: ['move'], redo: [] })
  })

  it('of an edit: the field shows the stored value', async () => {
    const after = ticket('c')
    if (!after) throw new Error('no ticket')
    useUndoStore
      .getState()
      .pushUpdate(P, [{ ticketId: 'c', before: { ...after, priority: 'low' }, after }])

    await runUndo(queryClient)

    expect(ticket('c')?.priority).toBe('high')
    expect(stacks()).toEqual({ undo: ['update'], redo: [] })
  })

  it('of a row sent to a sprint: the row is shown in the sprint it is in', async () => {
    useUndoStore
      .getState()
      .pushSprintMove(
        P,
        [{ ticketId: 'c', fromSprintId: null, toSprintId: SPRINT }],
        'Backlog',
        'Sprint 1',
      )

    await runUndo(queryClient)

    expect(showToast.error).toHaveBeenCalledWith(
      'Could not undo the sprint move',
      expect.anything(),
    )
    expect(ticket('c')?.sprintId).toBe(SPRINT)
    expect(stacks()).toEqual({ undo: ['sprintMove'], redo: [] })
  })

  it('of a column rename: the column shows the stored name', async () => {
    useUndoStore
      .getState()
      .pushColumnRename(P, 'doing', 'In Progress', 'Doing', null, null, null, null)

    await runUndo(queryClient)

    expect(showToast.error).toHaveBeenCalledWith(
      'Could not undo the column update',
      expect.anything(),
    )
    expect(Object.keys(shown())).toEqual(['To Do', 'Doing'])
    expect(stacks()).toEqual({ undo: ['columnRename'], redo: [] })
  })
})

describe('a redo the server did not carry out', () => {
  it('of a move: the card is shown where it is stored', async () => {
    // a was moved from Doing to To Do; that was undone, so it is in Doing
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'a', fromColumnId: 'doing', toColumnId: 'todo' }], 'Doing', 'To Do')
    const entry = useUndoStore.getState().popUndo()
    if (entry) useUndoStore.getState().pushRedo(entry)

    await runRedo(queryClient)

    expect(shown()).toEqual({ 'To Do': ['b', 'c'], Doing: ['a'] })
    expect(stacks()).toEqual({ undo: [], redo: ['move'] })
  })
})

describe('showStoredBoard', () => {
  it('keeps the board as it is when the tickets cannot be fetched', async () => {
    useBoardStore.getState().updateTickets(P, [{ ticketId: 'c', updates: { priority: 'low' } }])
    provider.getTickets.mockRejectedValue(new Error('offline'))

    await showStoredBoard(queryClient, P)

    // Not replaced by the older answer the query still holds
    expect(ticket('c')?.priority).toBe('low')
  })

  it('does nothing without a query client', async () => {
    useBoardStore.getState().updateTickets(P, [{ ticketId: 'c', updates: { priority: 'low' } }])

    await showStoredBoard(undefined, P)

    expect(ticket('c')?.priority).toBe('low')
    expect(provider.getTickets).toHaveBeenCalledTimes(1)
  })
})
