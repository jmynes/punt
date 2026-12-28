/**
 * The Ctrl+Z / Ctrl+Y dispatcher: one step at a time, the lock held until the
 * server has answered (PUNT-468 #5).
 */

import type { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/hooks/queries/use-tickets', () => ({
  updateTicketAPI: vi.fn(),
  placeTicketsAPI: vi.fn(),
  ticketKeys: { byProject: (id: string) => ['tickets', 'project', id] },
  columnKeys: { byProject: (id: string) => ['columns', 'project', id] },
}))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn() },
  rawToast: { dismiss: vi.fn() },
  getEffectiveDuration: (n: number) => n,
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn(() => 'toast-1') }))

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { rawToast, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import { runRedo, runUndo } from '../undo-dispatch'

const P = 'p1'
// What the fetch answers is not looked at here (show-stored.test.tsx does, with a real client)
const queryClient = {
  invalidateQueries: vi.fn(),
  getQueryState: vi.fn(),
} as unknown as QueryClient
const update = vi.mocked(updateTicketAPI)

const priorityOf = (id: string) =>
  useBoardStore
    .getState()
    .getColumns(P)
    .flatMap((c) => c.tickets)
    .find((t) => t.id === id)?.priority
const types = () => {
  const { undoStack, redoStack, isProcessing } = useUndoStore.getState()
  return {
    undo: undoStack.map((e) => e.action.type),
    redo: redoStack.map((e) => e.action.type),
    isProcessing,
  }
}

/** A request that stays in flight until `finish` is called. */
function held() {
  let finish: (value: ReturnType<typeof createMockTicket>) => void = () => {}
  let fail: (error: unknown) => void = () => {}
  update.mockImplementationOnce(
    () =>
      new Promise((resolve, reject) => {
        finish = resolve
        fail = reject
      }),
  )
  return { finish: () => finish(createMockTicket()), fail: (error: unknown) => fail(error) }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  update.mockResolvedValue(createMockTicket())
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  const tickets = ['a', 'b'].map((id, order) =>
    createMockTicket({
      id,
      number: order + 1,
      columnId: 'todo',
      order,
      projectId: P,
      priority: 'high',
    }),
  )
  useBoardStore.setState({
    projects: {
      [P]: [{ id: 'todo', name: 'todo', order: 0, projectId: P, tickets }] as ColumnWithTickets[],
    },
    _hasHydrated: true,
  })
  // Two edits: a's priority low -> high, then b's
  for (const ticket of tickets) {
    useUndoStore
      .getState()
      .pushUpdate(P, [
        { ticketId: ticket.id, before: { ...ticket, priority: 'low' }, after: ticket },
      ])
  }
})

describe('Ctrl+Z', () => {
  it('undoes the last action and releases the lock when the server has answered', async () => {
    expect(await runUndo(queryClient)).toBe(true)

    expect(priorityOf('b')).toBe('low')
    expect(priorityOf('a')).toBe('high')
    expect(types()).toEqual({ undo: ['update'], redo: ['update'], isProcessing: false })
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: 'Change undone' }),
    )
  })

  it('pressed again while the first request is on its way does nothing', async () => {
    const request = held()

    const first = runUndo(queryClient)
    expect(useUndoStore.getState().isProcessing).toBe(true)
    expect(await runUndo(queryClient)).toBe(false)
    expect(await runRedo(queryClient)).toBe(false)

    // The second press popped nothing and sent nothing
    expect(types()).toEqual({ undo: ['update'], redo: ['update'], isProcessing: true })
    expect(priorityOf('a')).toBe('high')
    expect(update).toHaveBeenCalledTimes(1)

    request.finish()
    expect(await first).toBe(true)
    expect(useUndoStore.getState().isProcessing).toBe(false)

    // Now the next one runs
    expect(await runUndo(queryClient)).toBe(true)
    expect(priorityOf('a')).toBe('low')
  })

  it('a failed undo takes its announcement back, shows what is stored and releases the lock', async () => {
    const request = held()
    const first = runUndo(queryClient)
    request.fail(new Error('offline'))
    await first

    expect(types()).toEqual({ undo: ['update', 'update'], redo: [], isProcessing: false })
    expect(rawToast.dismiss).toHaveBeenCalledWith('toast-1')
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the change', expect.anything())
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['tickets', 'project', P],
    })
  })

  it('with nothing to undo releases the lock at once', async () => {
    useUndoStore.setState({ undoStack: [] })

    expect(await runUndo(queryClient)).toBe(false)

    expect(useUndoStore.getState().isProcessing).toBe(false)
  })
})

describe('Ctrl+Y', () => {
  it('redoes what was undone, one step at a time', async () => {
    await runUndo(queryClient)
    const request = held()

    const first = runRedo(queryClient)
    expect(await runRedo(queryClient)).toBe(false)
    expect(await runUndo(queryClient)).toBe(false)
    request.finish()
    expect(await first).toBe(true)

    expect(priorityOf('b')).toBe('high')
    expect(types()).toEqual({ undo: ['update', 'update'], redo: [], isProcessing: false })
    expect(showUndoRedoToast).toHaveBeenLastCalledWith(
      'success',
      expect.objectContaining({ title: 'Change redone' }),
    )
  })

  it('with nothing to redo does nothing', async () => {
    expect(await runRedo(queryClient)).toBe(false)
    expect(useUndoStore.getState().isProcessing).toBe(false)
  })
})

describe('moves and sprint moves', () => {
  it('are announced with the keys of their tickets', async () => {
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'a', fromColumnId: 'todo', toColumnId: 'todo' }], 'To Do', 'Done')

    await runUndo(queryClient)
    expect(showUndoRedoToast).toHaveBeenLastCalledWith(
      'success',
      expect.objectContaining({ title: 'Move undone', description: expect.stringMatching(/-1$/) }),
    )

    await runRedo(queryClient)
    expect(showUndoRedoToast).toHaveBeenLastCalledWith(
      'success',
      expect.objectContaining({
        title: 'Ticket moved',
        description: expect.stringMatching(/-1 moved to Done$/),
      }),
    )
    // The entry the redo left names the columns the same way round
    expect(useUndoStore.getState().undoStack.at(-1)?.action).toMatchObject({
      fromColumnName: 'To Do',
      toColumnName: 'Done',
    })
  })
})
