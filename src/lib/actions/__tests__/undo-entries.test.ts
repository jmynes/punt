/**
 * Ctrl+Z / Ctrl+Y for moves and field edits, with the server replaced by a
 * mock: what happens to the board and to the two stacks when the request
 * works, and when it does not (PUNT-466 #8). The same against the real route
 * handlers: table-drop-parity.db.test.ts and undo-parity.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/hooks/queries/use-tickets', () => ({ updateTicketAPI: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import { redoEdit, redoMove, undoEdit, undoMove, undoSprintMove } from '../undo-entries'
import { putBackRedoneEntry, putBackUndoneEntry } from '../undo-failure'

const P = 'p1'

function seed() {
  const ticket = (id: string, columnId: string, order: number) =>
    createMockTicket({ id, columnId, order, projectId: P, priority: 'low' })
  const all = [ticket('a', 'todo', 0), ticket('b', 'doing', 1), ticket('x', 'doing', 2)]
  const columns = ['todo', 'doing'].map((id, order) => ({
    id,
    name: id,
    order,
    projectId: P,
    tickets: all.filter((t) => t.columnId === id),
  })) as ColumnWithTickets[]
  useBoardStore.setState({ projects: { [P]: columns }, _hasHydrated: true })
}

const layout = () =>
  Object.fromEntries(
    useBoardStore
      .getState()
      .getColumns(P)
      .map((column) => [column.id, column.tickets.map((t) => t.id)]),
  )
const find = (id: string) => {
  const ticket = useBoardStore
    .getState()
    .getColumns(P)
    .flatMap((column) => column.tickets)
    .find((t) => t.id === id)
  if (!ticket) throw new Error(`no ticket ${id}`)
  return ticket
}
const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  return { undo: undoStack, redo: redoStack }
}
const pop = (from: 'undo' | 'redo'): UndoEntry => {
  const store = useUndoStore.getState()
  const entry = from === 'undo' ? store.popUndo() : store.popRedo()
  if (!entry) throw new Error(`nothing to ${from}`)
  return entry
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(updateTicketAPI).mockResolvedValue(createMockTicket())
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  seed()
})

describe('a move entry that only knows the columns', () => {
  // b was moved from To Do to In Progress; the entry holds no places
  beforeEach(() => {
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' }], 'todo', 'doing')
  })

  it('undo returns the ticket to its column, on the board and on the server', async () => {
    const entry = pop('undo')

    expect(await undoMove(entry)).toBe(true)

    expect(layout()).toEqual({ todo: ['b', 'a'], doing: ['x'] })
    expect(updateTicketAPI).toHaveBeenCalledWith(P, 'b', { columnId: 'todo' }, {}, undefined)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('redo moves it again, and registers the undo of that', async () => {
    const entry = pop('undo')
    await undoMove(entry)
    vi.mocked(updateTicketAPI).mockClear()

    expect(await redoMove(pop('redo'))).toBe(true)

    expect(layout()).toEqual({ todo: ['a'], doing: ['b', 'x'] })
    expect(updateTicketAPI).toHaveBeenCalledWith(P, 'b', { columnId: 'doing' })
    expect(stacks().redo).toEqual([])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['move'])
  })

  it('a failed undo: the entry is back on the undo stack and the user is told', async () => {
    vi.mocked(updateTicketAPI).mockRejectedValue(new Error('offline'))
    const entry = pop('undo')

    expect(await undoMove(entry)).toBe(false)

    expect(stacks()).toEqual({ undo: [entry], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the move', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
  })

  it('a failed redo: the entry is back on the redo stack, and no undo entry is left of it', async () => {
    const entry = pop('undo')
    await undoMove(entry)
    vi.mocked(updateTicketAPI).mockRejectedValue(new Error('offline'))

    expect(await redoMove(pop('redo'))).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the move', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })
  })

  it('redo registers an undo entry that names the columns the same way round', async () => {
    const entry = pop('undo')
    await undoMove(entry)

    await redoMove(pop('redo'))

    expect(stacks().undo[0].action).toMatchObject({ fromColumnName: 'todo', toColumnName: 'doing' })
  })

  it.each([
    [410, 'This undo has expired'],
    [404, 'Ticket not found'],
    [403, 'Forbidden'],
  ])(
    'an undo the server refuses for good (%i) is dropped, with a message saying so',
    async (status, reason) => {
      vi.mocked(updateTicketAPI).mockRejectedValue(new HttpError(status, reason))
      const entry = pop('undo')

      expect(await undoMove(entry)).toBe(false)

      expect(stacks()).toEqual({ undo: [], redo: [] })
      expect(showToast.error).toHaveBeenCalledWith('Could not undo the move', {
        description: `${reason}. It can no longer be undone.`,
      })
    },
  )

  it.each([401, 429, 500, 503])(
    'an undo that failed with %i can be tried again',
    async (status) => {
      vi.mocked(updateTicketAPI).mockRejectedValue(new HttpError(status, 'no'))
      const entry = pop('undo')

      expect(await undoMove(entry)).toBe(false)

      expect(stacks()).toEqual({ undo: [entry], redo: [] })
      expect(showToast.error).toHaveBeenCalledWith('Could not undo the move', {
        description: 'The server did not save it. Press Ctrl+Z to try again.',
      })
    },
  )

  it('a redo the server refuses for good is dropped from both stacks', async () => {
    const entry = pop('undo')
    await undoMove(entry)
    vi.mocked(updateTicketAPI).mockRejectedValue(new HttpError(404, 'Ticket not found'))

    expect(await redoMove(pop('redo'))).toBe(false)

    expect(stacks()).toEqual({ undo: [], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the move', {
      description: 'Ticket not found. It can no longer be redone.',
    })
  })

  it('undo sends the activity token of the move with the request that puts the ticket back', async () => {
    const entry = pop('undo')
    entry.activityTokens = [
      { ticketId: 'b', undoToken: 'token-b' },
      { ticketId: 'other', undoToken: 'token-other' },
    ]

    await undoMove(entry)

    // One request, the ticket's own: nothing else can take history back
    expect(vi.mocked(updateTicketAPI).mock.calls).toHaveLength(1)
    const [, ticketId, , , tokens] = vi.mocked(updateTicketAPI).mock.calls[0]
    expect([ticketId, tokens]).toEqual(['b', ['token-b']])
  })

  it('redo keeps the token it is answered with in the entry that undoes the redo', async () => {
    await undoMove(pop('undo'))
    vi.mocked(updateTicketAPI).mockResolvedValue({
      ...createMockTicket({ id: 'b' }),
      _activity: { undoToken: 'token-of-the-redo' },
    } as never)

    await redoMove(pop('redo'))

    expect(vi.mocked(updateTicketAPI).mock.calls.at(-1)?.[4]).toBeUndefined()
    expect(stacks().undo[0].activityTokens).toEqual([
      { ticketId: 'b', undoToken: 'token-of-the-redo' },
    ])
  })
})

describe('an edit entry', () => {
  // a's priority was changed from low to high
  beforeEach(() => {
    const before = find('a')
    useBoardStore.getState().updateTicket(P, 'a', { priority: 'high' })
    useUndoStore
      .getState()
      .pushUpdate(P, [{ ticketId: 'a', before, after: { ...before, priority: 'high' } }])
  })

  it('undo writes the previous value of the edited field, and only that', async () => {
    const entry = pop('undo')

    expect(await undoEdit(entry)).toBe(true)

    expect(find('a').priority).toBe('low')
    expect(updateTicketAPI).toHaveBeenCalledTimes(1)
    expect(vi.mocked(updateTicketAPI).mock.calls[0].slice(0, 3)).toEqual([
      P,
      'a',
      { priority: 'low' },
    ])
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
  })

  it('a failed undo: the entry is back on the undo stack and the user is told', async () => {
    vi.mocked(updateTicketAPI).mockRejectedValue(new Error('offline'))
    const entry = pop('undo')

    expect(await undoEdit(entry)).toBe(false)

    expect(stacks()).toEqual({ undo: [entry], redo: [] })
    expect(showToast.error).toHaveBeenCalledWith('Could not undo the change', {
      description: 'The server did not save it. Press Ctrl+Z to try again.',
    })
  })

  it('redo applies it again; a failed redo stays on the redo stack', async () => {
    const entry = pop('undo')
    await undoEdit(entry)

    vi.mocked(updateTicketAPI).mockRejectedValue(new Error('offline'))
    expect(await redoEdit(pop('redo'))).toBe(false)
    expect(stacks()).toEqual({ undo: [], redo: [entry] })
    expect(showToast.error).toHaveBeenCalledWith('Could not redo the change', {
      description: 'The server did not save it. Press Ctrl+Y to try again.',
    })

    vi.mocked(updateTicketAPI).mockResolvedValue(createMockTicket())
    expect(await redoEdit(pop('redo'))).toBe(true)
    expect(find('a').priority).toBe('high')
    expect(stacks().redo).toEqual([])
    expect(stacks().undo.map((e) => e.action.type)).toEqual(['update'])
  })

  it('undo sends the activity token of the edit with the request that restores the field', async () => {
    const entry = pop('undo')
    entry.activityTokens = [{ ticketId: 'a', undoToken: 'token-a' }]

    await undoEdit(entry)

    expect(vi.mocked(updateTicketAPI).mock.calls).toHaveLength(1)
    const [, ticketId, fields, , tokens] = vi.mocked(updateTicketAPI).mock.calls[0]
    expect([ticketId, fields, tokens]).toEqual(['a', { priority: 'low' }, ['token-a']])
  })

  it('a failed undo keeps the token for the next try', async () => {
    const entry = pop('undo')
    entry.activityTokens = [{ ticketId: 'a', undoToken: 'token-a' }]
    vi.mocked(updateTicketAPI).mockRejectedValueOnce(new HttpError(500, 'Server error'))

    expect(await undoEdit(entry)).toBe(false)
    expect(await undoEdit(pop('undo'))).toBe(true)

    expect(vi.mocked(updateTicketAPI).mock.calls.map((call) => call[4])).toEqual([
      ['token-a'],
      ['token-a'],
    ])
  })

  it('redo keeps the token it is answered with in the entry that undoes the redo', async () => {
    await undoEdit(pop('undo'))
    vi.mocked(updateTicketAPI).mockResolvedValue({
      ...createMockTicket({ id: 'a' }),
      _activity: { undoToken: 'token-of-the-redo' },
    } as never)

    await redoEdit(pop('redo'))

    expect(stacks().undo[0].activityTokens).toEqual([
      { ticketId: 'a', undoToken: 'token-of-the-redo' },
    ])
  })
})

describe('putting an entry back', () => {
  const entry = (): UndoEntry => {
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' }], 'todo', 'doing')
    return pop('undo')
  }

  it('an undone entry returns from the redo stack to the undo stack', () => {
    const undone = entry()
    useUndoStore.getState().pushRedo(undone)

    putBackUndoneEntry(undone)

    expect(stacks()).toEqual({ undo: [undone], redo: [] })
  })

  it('an undone entry that was redone in the meantime is left alone', () => {
    const undone = entry()

    putBackUndoneEntry(undone)

    expect(stacks()).toEqual({ undo: [], redo: [] })
  })

  it('a redone entry returns to the redo stack, in place of the undo entry it registered', () => {
    const redone = entry()
    useUndoStore.getState().pushUndo({ ...redone })
    const registered = stacks().undo[0]

    putBackRedoneEntry(redone, registered)

    expect(stacks()).toEqual({ undo: [], redo: [redone] })
  })

  it('a redone entry whose undo entry is gone is left alone', () => {
    const redone = entry()

    putBackRedoneEntry(redone, undefined)
    putBackRedoneEntry(redone, { ...redone })

    expect(stacks()).toEqual({ undo: [], redo: [] })
  })
})

describe('an entry of another type', () => {
  it('is refused: the caller picks the function by the type of the entry', () => {
    useUndoStore
      .getState()
      .pushMove(P, [{ ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' }], 'todo', 'doing')

    expect(() => undoSprintMove(pop('undo'))).toThrow('Expected a sprintMove undo entry, got move')
  })
})
