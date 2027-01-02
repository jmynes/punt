/**
 * Ctrl+Z / Ctrl+Y for column changes, with the server replaced by a mock
 * fetch: what happens to the board and to the two stacks when a request works,
 * when it fails and can be tried again, and when it is refused for good
 * (PUNT-468 #1).
 */

import type { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-1' }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn() },
  getEffectiveDuration: (n: number) => n,
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import {
  redoColumnCreate,
  redoColumnDelete,
  redoColumnRename,
  undoColumnCreate,
  undoColumnDelete,
  undoColumnRename,
} from '../column-undo'

const P = 'p1'
const fetchMock = vi.mocked(apiFetch)
// What the fetch answers is not looked at here (show-stored.test.tsx does, with a real client)
const queryClient = {
  invalidateQueries: vi.fn(),
  getQueryState: vi.fn(),
} as unknown as QueryClient

const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 })
const refused = (status: number, error = 'no') =>
  new Response(JSON.stringify({ error }), { status })

/** The requests sent so far: "PATCH /api/..." with the body. */
const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => [
    `${init?.method} ${url}`,
    init?.body ? JSON.parse(String(init.body)) : undefined,
  ])

function column(id: string, order: number, ticketIds: string[] = []): ColumnWithTickets {
  return {
    id,
    name: id,
    icon: null,
    color: null,
    order,
    projectId: P,
    tickets: ticketIds.map((ticketId, index) =>
      createMockTicket({ id: ticketId, columnId: id, order: index, projectId: P }),
    ),
  } as ColumnWithTickets
}

const board = () =>
  Object.fromEntries(
    useBoardStore
      .getState()
      .getColumns(P)
      .map((c) => [c.name, c.tickets.map((t) => t.id)]),
  )
const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  return { undo: undoStack, redo: redoStack }
}
function pop(from: 'undo' | 'redo'): UndoEntry {
  const store = useUndoStore.getState()
  const entry = from === 'undo' ? store.popUndo() : store.popRedo()
  if (!entry) throw new Error(`nothing to ${from}`)
  return entry
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(isDemoMode).mockReturnValue(false)
  fetchMock.mockImplementation(async () => ok())
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  useBoardStore.setState({
    projects: { [P]: [column('todo', 0, ['a']), column('doing', 1, ['b'])] },
    _hasHydrated: true,
  })
})

describe('a column that was renamed', () => {
  // "doing" was called "wip" before
  beforeEach(() => {
    useUndoStore
      .getState()
      .pushColumnRename(P, 'doing', 'wip', 'doing', 'old-icon', null, '#111', null)
  })

  it('undo shows and stores the previous name, icon and colour', async () => {
    const entry = pop('undo')

    expect(await undoColumnRename(entry, queryClient)).toBe(true)

    expect(Object.keys(board())).toEqual(['todo', 'wip'])
    expect(requests()).toEqual([
      ['PATCH /api/projects/p1/columns/doing', { name: 'wip', icon: 'old-icon', color: '#111' }],
    ])
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'X-Tab-Id': 'tab-1' })
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: 'Column update undone' }),
    )
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it.each([500, 401, 429])(
    'an undo that failed with %i keeps the entry, says so and shows what is stored',
    async (status) => {
      fetchMock.mockResolvedValue(refused(status))
      const entry = pop('undo')

      expect(await undoColumnRename(entry, queryClient)).toBe(false)

      expect(stacks()).toEqual({ undo: [entry], redo: [] })
      expect(showToast.error).toHaveBeenCalledWith('Could not undo the column update', {
        description: 'The server did not save it. Press Ctrl+Z to try again.',
      })
      expect(showUndoRedoToast).not.toHaveBeenCalled()
      expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
        queryKey: ['columns', 'project', P],
      })
    },
  )

  it('an undo that could not reach the server keeps the entry too', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const entry = pop('undo')

    expect(await undoColumnRename(entry, queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [entry], redo: [] })
  })

  it('an undo the server refuses for good drops the entry and says it cannot be undone', async () => {
    fetchMock.mockResolvedValue(refused(404, 'Column not found'))

    expect(await undoColumnRename(pop('undo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the column update', {
      description: 'Column not found. It can no longer be undone.',
    })
  })

  it('redo applies the new look again; a failed redo stays on the redo stack', async () => {
    const entry = pop('undo')
    await undoColumnRename(entry, queryClient)

    fetchMock.mockResolvedValue(refused(503))
    expect(await redoColumnRename(pop('redo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the column update', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })

    fetchMock.mockResolvedValue(ok())
    expect(await redoColumnRename(pop('redo'), queryClient)).toBe(true)
    expect(Object.keys(board())).toEqual(['todo', 'doing'])
    expect(requests().at(-1)).toEqual([
      'PATCH /api/projects/p1/columns/doing',
      { name: 'doing', icon: null, color: null },
    ])
    expect(stacks().redo).toEqual([])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['columnRename'])
  })

  it('demo mode changes the board and sends nothing', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)

    expect(await undoColumnRename(pop('undo'), queryClient)).toBe(true)

    expect(Object.keys(board())).toEqual(['todo', 'wip'])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('a column that was created', () => {
  // "doing" was created and took ticket b from "todo"
  beforeEach(() => {
    useUndoStore
      .getState()
      .pushColumnCreate(P, 'doing', 'doing', false, [{ ticketId: 'b', fromColumnId: 'todo' }])
  })

  it('undo sends its tickets back and deletes it', async () => {
    const entry = pop('undo')

    expect(await undoColumnCreate(entry, queryClient)).toBe(true)

    expect(board()).toEqual({ todo: ['a', 'b'] })
    expect(requests()).toEqual([
      ['PATCH /api/projects/p1/tickets/b', { columnId: 'todo' }],
      ['DELETE /api/projects/p1/columns/doing', undefined],
    ])
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
  })

  it('a ticket that could not be moved back fails the undo: the entry stays', async () => {
    fetchMock.mockResolvedValueOnce(refused(500))
    const entry = pop('undo')

    expect(await undoColumnCreate(entry, queryClient)).toBe(false)

    // The column was not deleted
    expect(requests().map(([request]) => request)).toEqual(['PATCH /api/projects/p1/tickets/b'])
    expect(stacks()).toEqual({ undo: [entry], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the column creation', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['tickets', 'project', P],
    })
  })

  it('a ticket deleted since, and a column deleted elsewhere, do not fail it', async () => {
    fetchMock.mockResolvedValue(refused(404))

    expect(await undoColumnCreate(pop('undo'), queryClient)).toBe(true)

    expect(stacks().redo).toHaveLength(1)
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('redo creates a column of that name and moves the tickets into it', async () => {
    await undoColumnCreate(pop('undo'), queryClient)
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce(ok({ id: 'doing-2', name: 'doing', order: 1, projectId: P }))

    expect(await redoColumnCreate(pop('redo'), queryClient)).toBe(true)

    expect(board()).toEqual({ todo: ['a'], doing: ['b'] })
    expect(requests()).toEqual([
      ['POST /api/projects/p1/columns', { name: 'doing' }],
      ['PATCH /api/projects/p1/tickets/b', { columnId: 'doing-2' }],
    ])
    expect(stacks().redo).toEqual([])
    expect(stacks().undo[0].action).toMatchObject({ type: 'columnCreate', columnId: 'doing-2' })
  })

  it('a redo that fails after the column was created keeps the entry, and the retry does not create a second column', async () => {
    const entry = pop('undo')
    await undoColumnCreate(entry, queryClient)
    fetchMock.mockClear()
    fetchMock
      .mockResolvedValueOnce(ok({ id: 'doing-2', name: 'doing', order: 1, projectId: P }))
      .mockResolvedValueOnce(refused(500))

    expect(await redoColumnCreate(pop('redo'), queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the column creation', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })

    fetchMock.mockClear()
    expect(await redoColumnCreate(pop('redo'), queryClient)).toBe(true)
    expect(requests()).toEqual([['PATCH /api/projects/p1/tickets/b', { columnId: 'doing-2' }]])
    expect(stacks().undo[0].action).toMatchObject({ columnId: 'doing-2' })
  })

  it('a redo the server refuses for good is dropped', async () => {
    await undoColumnCreate(pop('undo'), queryClient)
    fetchMock.mockResolvedValue(refused(403, 'Forbidden'))

    expect(await redoColumnCreate(pop('redo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the column creation', {
      description: 'Forbidden. It can no longer be redone.',
    })
  })
})

describe('a column that was deleted', () => {
  // "review" (second of three, holding c) was deleted; c went to "todo"
  beforeEach(() => {
    const deleted = { ...column('review', 1, ['c']), icon: 'eye' }
    useBoardStore.setState({
      projects: { [P]: [column('todo', 0, ['a', 'c']), column('doing', 1, ['b'])] },
    })
    useUndoStore.getState().pushColumnDelete(P, deleted, 'todo')
  })

  const created = () => ok({ id: 'review-2', name: 'review', order: 2, projectId: P })

  it('undo recreates it in its place with its tickets', async () => {
    fetchMock.mockResolvedValueOnce(created())
    const entry = pop('undo')

    expect(await undoColumnDelete(entry, queryClient)).toBe(true)

    expect(board()).toEqual({ todo: ['a'], review: ['c'], doing: ['b'] })
    expect(requests()).toEqual([
      ['POST /api/projects/p1/columns', { name: 'review' }],
      ['PATCH /api/projects/p1/columns/review-2', { icon: 'eye', order: 1 }],
      ['PATCH /api/projects/p1/tickets/c', { columnId: 'review-2' }],
    ])
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    // Redo deletes the column under its new id
    expect(entry.action).toMatchObject({ column: { id: 'review-2' } })
  })

  it('undo brings back the tickets the server moved, also those this tab did not know', async () => {
    useUndoStore.setState({ undoStack: [], redoStack: [] })
    useUndoStore
      .getState()
      .pushColumnDelete(P, column('review', 1, ['c']), 'todo', false, ['c', 'unknown'])
    fetchMock.mockResolvedValueOnce(created())

    expect(await undoColumnDelete(pop('undo'), queryClient)).toBe(true)

    expect(requests().slice(2)).toEqual([
      ['PATCH /api/projects/p1/tickets/c', { columnId: 'review-2' }],
      ['PATCH /api/projects/p1/tickets/unknown', { columnId: 'review-2' }],
    ])
  })

  it('undo brings its colour back, and its tickets as they are now', async () => {
    useUndoStore.setState({ undoStack: [], redoStack: [] })
    const deleted = { ...column('review', 1, ['c', 'deleted-since']), color: '#112233' }
    useUndoStore.getState().pushColumnDelete(P, deleted, 'todo')
    // c was renamed and moved on after the column was deleted
    const moved = { ...column('doing', 1, ['b', 'c']) }
    moved.tickets[1].title = 'Renamed since'
    useBoardStore.setState({ projects: { [P]: [column('todo', 0, ['a']), moved] } })
    fetchMock.mockResolvedValueOnce(created())

    expect(await undoColumnDelete(pop('undo'), queryClient)).toBe(true)

    expect(requests()[1][1]).toEqual({ color: '#112233', order: 1 })
    expect(board()).toEqual({ todo: ['a'], review: ['c'], doing: ['b'] })
    const restored = useBoardStore.getState().getColumns(P)[1].tickets[0]
    expect(restored).toMatchObject({ title: 'Renamed since', columnId: 'review-2' })
  })

  it('redo also moves tickets that came into the column since, and undo brings them back', async () => {
    fetchMock.mockResolvedValueOnce(created())
    useUndoStore.setState({ undoStack: [], redoStack: [] })
    useUndoStore.getState().pushColumnDelete(P, column('review', 1), 'todo')
    await undoColumnDelete(pop('undo'), queryClient)
    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce(ok({ success: true, movedTicketIds: ['new'] }))

    expect(await redoColumnDelete(pop('redo'), queryClient)).toBe(true)
    expect(requests()).toEqual([
      ['DELETE /api/projects/p1/columns/review-2?moveTicketsTo=todo', undefined],
    ])

    fetchMock.mockClear()
    fetchMock.mockResolvedValueOnce(created())
    await undoColumnDelete(pop('undo'), queryClient)
    expect(requests().at(-1)?.[0]).toBe('PATCH /api/projects/p1/tickets/new')
  })

  it('an undo that fails half-way keeps the entry; the retry goes on with the column it created', async () => {
    fetchMock
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(refused(500))
    const entry = pop('undo')

    expect(await undoColumnDelete(entry, queryClient)).toBe(false)
    expect(stacks()).toEqual({ undo: [entry], redo: [] })
    expect(board()).toEqual({ todo: ['a', 'c'], doing: ['b'] })
    expect(showToast.error).toHaveBeenCalledWith('Could not restore the column', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })

    fetchMock.mockClear()
    fetchMock.mockImplementation(async () => ok())
    expect(await undoColumnDelete(pop('undo'), queryClient)).toBe(true)
    expect(requests().map(([request]) => request)).not.toContain('POST /api/projects/p1/columns')
    expect(board()).toEqual({ todo: ['a'], review: ['c'], doing: ['b'] })
  })

  it('a refusal to recreate it drops the entry', async () => {
    fetchMock.mockResolvedValue(refused(403, 'Forbidden'))

    expect(await undoColumnDelete(pop('undo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not restore the column', {
      description: 'Forbidden. It can no longer be undone.',
    })
  })

  it('redo deletes it again and sends its tickets where they went before', async () => {
    fetchMock.mockResolvedValueOnce(created())
    await undoColumnDelete(pop('undo'), queryClient)
    fetchMock.mockClear()

    expect(await redoColumnDelete(pop('redo'), queryClient)).toBe(true)

    expect(board()).toEqual({ todo: ['a', 'c'], doing: ['b'] })
    expect(requests()).toEqual([
      ['DELETE /api/projects/p1/columns/review-2?moveTicketsTo=todo', undefined],
    ])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['columnDelete'])
  })

  it('a failed redo stays on the redo stack and leaves no undo entry', async () => {
    fetchMock.mockResolvedValueOnce(created())
    const entry = pop('undo')
    await undoColumnDelete(entry, queryClient)
    fetchMock.mockResolvedValue(refused(500))

    expect(await redoColumnDelete(pop('redo'), queryClient)).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the column deletion', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })
  })
})

describe('an entry of another type', () => {
  it('is left alone', async () => {
    useUndoStore.getState().pushColumnCreate(P, 'doing', 'doing')
    const entry = pop('undo')

    expect(await undoColumnRename(entry)).toBe(false)
    expect(await redoColumnRename(entry)).toBe(false)
    expect(await undoColumnDelete(entry)).toBe(false)
    expect(await redoColumnDelete(entry)).toBe(false)
    useUndoStore.getState().pushColumnRename(P, 'doing', 'a', 'b', null, null, null, null)
    expect(await undoColumnCreate(pop('undo'))).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
