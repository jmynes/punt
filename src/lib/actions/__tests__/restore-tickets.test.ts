import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { batchDeleteTicketsAPI, restoreTicketsAPI } from '@/hooks/queries/use-tickets'
import { TicketBatchError, type TicketRestoreNote } from '@/lib/data-provider'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { trackPendingCreates } from '../pending-creates'
import {
  redoDeleteTickets,
  redoPasteTickets,
  redoTicketCreate,
  undoDeleteTickets,
  undoPasteTickets,
  undoTicketCreate,
} from '../restore-tickets'

vi.mock('@/hooks/queries/use-tickets', () => ({
  batchDeleteTicketsAPI: vi.fn(),
  restoreTicketsAPI: vi.fn(),
  ticketKeys: { byProject: (projectId: string) => ['tickets', 'project', projectId] },
}))
vi.mock('@/hooks/queries/use-activity', () => ({
  activityKeys: {
    forTicket: (projectId: string, ticketId: string) => ['activity', projectId, ticketId],
  },
}))
vi.mock('@/hooks/queries/use-comments', () => ({
  commentKeys: {
    forTicket: (projectId: string, ticketId: string) => ['comments', projectId, ticketId],
  },
}))
vi.mock('@/hooks/queries/use-attachments', () => ({
  attachmentKeys: {
    forTicket: (projectId: string, ticketId: string) => ['attachments', projectId, ticketId],
  },
}))
vi.mock('@/hooks/queries/use-ticket-links', () => ({
  ticketLinkKeys: {
    byTicket: (projectId: string, ticketId: string) => ['ticketLinks', projectId, ticketId],
  },
}))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() },
  getEffectiveDuration: (duration: number) => duration,
}))
vi.mock('@/lib/undo-toast', () => ({
  showUndoRedoToast: vi.fn(),
}))

const mockRestore = vi.mocked(restoreTicketsAPI)
const mockBatchDelete = vi.mocked(batchDeleteTicketsAPI)
const PROJECT_ID = 'project-1'

function seedBoard(tickets: TicketWithRelations[]) {
  const columns: ColumnWithTickets[] = [
    { id: 'col-1', name: 'To Do', order: 0, projectId: PROJECT_ID, tickets },
    { id: 'col-2', name: 'Done', order: 1, projectId: PROJECT_ID, tickets: [] },
  ]
  useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
}

function boardTickets() {
  return useBoardStore
    .getState()
    .getColumns(PROJECT_ID)
    .flatMap((c) => c.tickets)
}

function boardIds() {
  return boardTickets().map((t) => t.id)
}

/**
 * What the server holds behind each undo token: the ticket as it was deleted.
 * The client sends only the token; the answer is the server's own copy.
 */
const serverSnapshots = new Map<string, TicketWithRelations>()

/** The server restores every token it issued and answers with its own copies. */
function serverRestores(notes: TicketRestoreNote[] = []) {
  mockRestore.mockImplementation(async (_projectId, undoTokens) => {
    const tickets = new Map<string, TicketWithRelations>()
    for (const token of undoTokens) {
      const snapshot = serverSnapshots.get(token)
      if (!snapshot) throw new TicketBatchError('This undo is not valid', undefined, 400)
      tickets.set(snapshot.id, { ...snapshot, title: `${snapshot.title} (from server)` })
    }
    return { tickets, notes, alreadyRestored: [] }
  })
}

/** The server deletes every ticket except those listed and issues a fresh token for each. */
function serverDeletes({
  except = [] as string[],
  status,
}: {
  except?: string[]
  status?: number
} = {}) {
  let issued = 0
  mockBatchDelete.mockImplementation(async (_projectId, ids) => {
    const succeeded = ids.filter((id) => !except.includes(id))
    const failed = ids.filter((id) => except.includes(id))
    return {
      succeeded,
      failed,
      undoTokens: new Map(succeeded.map((id) => [id, `fresh-token-${++issued}-${id}`])),
      // What each refused delete threw: no status means the server did not answer
      errors: new Map(
        failed.map((id) => [
          id,
          status === undefined ? new Error('offline') : new HttpError(status, 'no'),
        ]),
      ),
    }
  })
}

function popUndo() {
  const entry = useUndoStore.getState().popUndo()
  if (!entry) throw new Error('expected an undo entry')
  return entry
}

function popRedo() {
  const entry = useUndoStore.getState().popRedo()
  if (!entry) throw new Error('expected a redo entry')
  return entry
}

const second = createMockTicket({ id: 'real-2', number: 2, title: 'Second' })
const fifth = createMockTicket({ id: 'real-5', number: 5, title: 'Fifth', columnId: 'col-2' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  seedBoard([createMockTicket({ id: 'kept', number: 1, title: 'Kept' })])
  useSelectionStore.setState({ selectedTicketIds: new Set(), copiedTicketIds: [] })
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  useUIStore.setState({ activeTicketId: null })
  useProjectsStore.setState({
    projects: [{ id: PROJECT_ID, key: 'PUNT', name: 'Punt', color: '#3b82f6' }],
  })
  vi.mocked(showUndoRedoToast).mockReturnValue('optimistic-toast')
  serverSnapshots.clear()
  serverSnapshots.set('token-2', second)
  serverSnapshots.set('token-5', fifth)
  serverRestores()
  serverDeletes()
})

describe('undoDeleteTickets', () => {
  const queryClient = new QueryClient()

  /** Two tickets were deleted; the entry is taken off the undo stack as Ctrl+Z does. */
  function deletedEntry() {
    useUndoStore.getState().pushDeletedBatch(PROJECT_ID, [
      { ticket: second, columnId: 'col-1', undoToken: 'token-2' },
      { ticket: fifth, columnId: 'col-2', undoToken: 'token-5' },
    ])
    return popUndo()
  }

  it('sends the undo tokens and nothing else: the server restores from what it signed', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(mockRestore).toHaveBeenCalledTimes(1)
    expect(mockRestore).toHaveBeenCalledWith(PROJECT_ID, ['token-2', 'token-5'])
  })

  it('shows the tickets at once and swaps in the server copies when it answers', async () => {
    let answer!: () => void
    mockRestore.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({
              tickets: new Map([
                ['real-2', { ...second, title: 'Second (from server)' }],
                ['real-5', { ...fifth, title: 'Fifth (from server)' }],
              ]),
              notes: [],
              alreadyRestored: [],
            })
        }),
    )

    const undoing = undoDeleteTickets(deletedEntry(), queryClient)
    await vi.waitFor(() => expect(mockRestore).toHaveBeenCalled())
    expect(boardIds()).toEqual(['kept', 'real-2', 'real-5'])

    answer()
    await undoing

    expect(boardTickets().map((t) => t.title)).toEqual([
      'Kept',
      'Second (from server)',
      'Fifth (from server)',
    ])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: '2 tickets restored', description: 'PUNT-2, PUNT-5' }),
    )
  })

  it('leaves a redo entry for the restored tickets, without the spent tokens', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)

    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toHaveLength(1)
    const action = redoStack[0].action
    if (action.type !== 'delete') throw new Error('expected a delete entry')
    expect(action.tickets.map((t) => [t.ticket.id, t.columnId, t.undoToken])).toEqual([
      ['real-2', 'col-1', undefined],
      ['real-5', 'col-2', undefined],
    ])
  })

  it('refreshes what was cached about the restored tickets and the ticket list', async () => {
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')

    await undoDeleteTickets(deletedEntry(), queryClient)

    const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey)
    for (const kind of ['activity', 'comments', 'attachments', 'ticketLinks']) {
      expect(keys).toContainEqual([kind, PROJECT_ID, 'real-2'])
      expect(keys).toContainEqual([kind, PROJECT_ID, 'real-5'])
    }
    // Subtasks were attached again on the server
    expect(keys).toContainEqual(['tickets', 'project', PROJECT_ID])
  })

  it('tells the user what a ticket was restored without', async () => {
    serverRestores([
      { ticketId: 'real-2', key: 'PUNT-2', notes: ['without label "urgent" (deleted)'] },
    ])

    await undoDeleteTickets(deletedEntry(), queryClient)

    // The restore went through, and the dropped label is named
    expect(boardIds()).toEqual(['kept', 'real-2', 'real-5'])
    expect(showToast.error).not.toHaveBeenCalled()
    expect(showToast.warning).toHaveBeenCalledWith(
      'PUNT-2 was restored with changes',
      expect.objectContaining({
        description: 'PUNT-2: restored without label "urgent" (deleted)',
      }),
    )
  })

  it('says nothing more when everything came back', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)
    expect(showToast.warning).not.toHaveBeenCalled()
  })

  it('puts a ticket in the column the server restored it to', async () => {
    mockRestore.mockResolvedValue({
      tickets: new Map([
        ['real-2', { ...second, columnId: 'col-2' }],
        ['real-5', fifth],
      ]),
      notes: [],
      alreadyRestored: [],
    })

    await undoDeleteTickets(deletedEntry(), queryClient)

    const columns = useBoardStore.getState().getColumns(PROJECT_ID)
    expect(columns[1].tickets.map((t) => t.id)).toEqual(['real-2', 'real-5'])
  })

  it('closes the drawer and clears the selection', async () => {
    useUIStore.setState({ activeTicketId: 'real-2' })
    useSelectionStore.setState({ selectedTicketIds: new Set(['kept']) })

    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(useUIStore.getState().activeTicketId).toBeNull()
    expect(useSelectionStore.getState().selectedTicketIds.size).toBe(0)
  })

  it('takes the tickets off again and keeps the undo when the server could not be reached', async () => {
    mockRestore.mockRejectedValue(new TicketBatchError('Failed to fetch'))
    const entry = deletedEntry()

    await undoDeleteTickets(entry, queryClient)

    expect(boardIds()).toEqual(['kept'])
    expect(showToast.dismiss).toHaveBeenCalledWith('optimistic-toast')
    expect(showToast.error).toHaveBeenCalledWith(
      '2 tickets could not be restored',
      expect.objectContaining({
        description: 'Failed to fetch. None of them was saved. Press Ctrl+Z to try again.',
      }),
    )
    // Still deleted, and the delete is still the action to undo
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toEqual([entry])
    expect(redoStack).toHaveLength(0)
  })

  it.each([
    [410, 'This undo has expired'],
    [403, 'Forbidden'],
  ])(
    'drops the undo when the server refuses for good (%i), and says so',
    async (status, reason) => {
      mockRestore.mockRejectedValue(new TicketBatchError(reason, undefined, status))

      await undoDeleteTickets(deletedEntry(), queryClient)

      expect(boardIds()).toEqual(['kept'])
      expect(showToast.error).toHaveBeenCalledWith(
        '2 tickets could not be restored',
        expect.objectContaining({
          description: `${reason}. None of them was saved. It can no longer be undone.`,
        }),
      )
      const { undoStack, redoStack } = useUndoStore.getState()
      expect(undoStack).toHaveLength(0)
      expect(redoStack).toHaveLength(0)
    },
  )

  it.each([401, 429, 503])('keeps the undo when the request failed with %i', async (status) => {
    mockRestore.mockRejectedValue(new TicketBatchError('no', undefined, status))
    const entry = deletedEntry()

    await undoDeleteTickets(entry, queryClient)

    expect(useUndoStore.getState().undoStack).toEqual([entry])
    expect(showToast.error).toHaveBeenCalledWith(
      '2 tickets could not be restored',
      expect.objectContaining({
        description: 'no. None of them was saved. Press Ctrl+Z to try again.',
      }),
    )
  })

  it('treats a retry as done when the first try restored the tickets and only its answer was lost', async () => {
    // The request timed out on the way back: the server restored the tickets
    mockRestore.mockRejectedValueOnce(new TicketBatchError('Failed to fetch'))
    await undoDeleteTickets(deletedEntry(), queryClient)
    expect(boardIds()).toEqual(['kept'])
    vi.mocked(showToast.error).mockClear()

    // Ctrl+Z again, as the message said. The server answers with the tickets
    // as they are and says it had restored them already.
    mockRestore.mockImplementationOnce(async (_projectId, undoTokens) => ({
      tickets: new Map(
        undoTokens.map((token) => {
          const snapshot = serverSnapshots.get(token) as TicketWithRelations
          return [snapshot.id, { ...snapshot, title: `${snapshot.title} (from server)` }]
        }),
      ),
      notes: [],
      alreadyRestored: ['real-2', 'real-5'],
    }))
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
    await undoDeleteTickets(popUndo(), queryClient)

    // The tickets are shown, nothing is reported as failed, and the list is
    // read again from the server
    expect(boardTickets().map((t) => t.title)).toEqual([
      'Kept',
      'Second (from server)',
      'Fifth (from server)',
    ])
    expect(showToast.error).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['tickets', 'project', PROJECT_ID] })
    // Undone: redo deletes them again
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toHaveLength(1)
  })

  it('still reports a real conflict: the number was taken by another ticket', async () => {
    mockRestore.mockRejectedValue(
      new TicketBatchError(
        'PUNT-2 cannot be restored: its number is in use by another ticket',
        undefined,
        409,
      ),
    )

    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(boardIds()).toEqual(['kept'])
    expect(showToast.error).toHaveBeenCalledWith(
      '2 tickets could not be restored',
      expect.objectContaining({
        description:
          'PUNT-2 cannot be restored: its number is in use by another ticket. None of them was saved. It can no longer be undone.',
      }),
    )
    expect(useUndoStore.getState().undoStack).toHaveLength(0)
  })

  it('drops the undo when the server refuses it for good', async () => {
    // Used up, expired, or not this user's: asking again cannot help
    mockRestore.mockRejectedValue(new TicketBatchError('This undo has expired', undefined, 410))

    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(boardIds()).toEqual(['kept'])
    expect(showToast.error).toHaveBeenCalledWith(
      '2 tickets could not be restored',
      expect.objectContaining({
        description: 'This undo has expired. None of them was saved. It can no longer be undone.',
      }),
    )
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toHaveLength(0)
  })

  it('asks for nothing when the delete left no token to restore from', async () => {
    useUndoStore
      .getState()
      .pushDeletedBatch(PROJECT_ID, [{ ticket: second, columnId: 'col-1', undoToken: null }])

    await undoDeleteTickets(popUndo(), queryClient)

    expect(mockRestore).not.toHaveBeenCalled()
    expect(boardIds()).toEqual(['kept'])
    expect(showToast.error).toHaveBeenCalledWith('Ticket cannot be restored', expect.anything())
    expect(useUndoStore.getState().undoStack).toHaveLength(0)
  })

  it('ignores an entry of another kind', async () => {
    useUndoStore.getState().pushPaste(PROJECT_ID, [{ ticket: second, columnId: 'col-1' }])
    await undoDeleteTickets(popUndo(), queryClient)
    expect(mockRestore).not.toHaveBeenCalled()
  })
})

describe('redoDeleteTickets', () => {
  /** A delete was undone: the tickets are back and the entry is on the redo stack. */
  function redoEntry() {
    seedBoard([createMockTicket({ id: 'kept', number: 1 }), second, fifth])
    useUndoStore.getState().pushRedo({
      action: {
        type: 'delete',
        tickets: [
          { ticket: second, columnId: 'col-1' },
          { ticket: fifth, columnId: 'col-1' },
        ],
      },
      timestamp: 1,
      projectId: PROJECT_ID,
    })
    return popRedo()
  }

  it('deletes the tickets again and keeps the fresh tokens for the next undo', async () => {
    await redoDeleteTickets(redoEntry())

    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['real-2', 'real-5'])
    expect(boardIds()).toEqual(['kept'])
    const { undoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(1)
    const action = undoStack[0].action
    if (action.type !== 'delete') throw new Error('expected a delete entry')
    // The tokens of THESE deletes: undo restores the tickets as they are now
    expect(action.tickets.map((t) => t.undoToken)).toEqual([
      'fresh-token-1-real-2',
      'fresh-token-2-real-5',
    ])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'error',
      expect.objectContaining({ title: '2 tickets deleted' }),
    )
  })

  it('deletes the tickets as they are on the board now, not as they were', async () => {
    const entry = redoEntry()
    useBoardStore.getState().updateTicket(PROJECT_ID, 'real-2', { title: 'Edited since' })

    await redoDeleteTickets(entry)

    const action = useUndoStore.getState().undoStack[0].action
    if (action.type !== 'delete') throw new Error('expected a delete entry')
    expect(action.tickets[0].ticket.title).toBe('Edited since')
  })

  it('keeps the other redo entries', async () => {
    const earlier = {
      action: { type: 'paste' as const, tickets: [] },
      timestamp: 0,
      projectId: PROJECT_ID,
    }
    useUndoStore.getState().pushRedo(earlier)

    await redoDeleteTickets(redoEntry())

    expect(useUndoStore.getState().redoStack).toEqual([earlier])
  })

  it('puts back a ticket the server did not delete and keeps its redo', async () => {
    serverDeletes({ except: ['real-5'] })

    await redoDeleteTickets(redoEntry())

    expect(boardIds()).toEqual(['kept', 'real-5'])
    expect(showToast.error).toHaveBeenCalledWith('Ticket could not be removed', expect.anything())
    const { undoStack, redoStack } = useUndoStore.getState()
    const undone = undoStack[0].action
    const redo = redoStack[0].action
    if (undone.type !== 'delete' || redo.type !== 'delete') throw new Error('expected deletes')
    expect(undone.tickets.map((t) => t.ticket.id)).toEqual(['real-2'])
    expect(redo.tickets.map((t) => t.ticket.id)).toEqual(['real-5'])
  })

  it('a ticket somebody else deleted already counts as deleted: nothing is left to redo', async () => {
    serverDeletes({ except: ['real-5'], status: 404 })

    await redoDeleteTickets(redoEntry())

    expect(boardIds()).toEqual(['kept'])
    expect(showToast.error).not.toHaveBeenCalled()
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(redoStack).toHaveLength(0)
    const undone = undoStack[0].action
    if (undone.type !== 'delete') throw new Error('expected a delete')
    // No token of ours for it: undo restores the other one
    expect(undone.tickets.map((t) => [t.ticket.id, typeof t.undoToken])).toEqual([
      ['real-2', 'string'],
      ['real-5', 'object'],
    ])
  })

  it('a ticket the server refuses to delete for good is shown again and its redo dropped', async () => {
    serverDeletes({ except: ['real-5'], status: 403 })

    await redoDeleteTickets(redoEntry())

    expect(boardIds()).toEqual(['kept', 'real-5'])
    expect(showToast.error).toHaveBeenCalledWith('Ticket could not be removed', {
      description: expect.stringMatching(/It can no longer be redone\.$/),
    })
    expect(useUndoStore.getState().redoStack).toHaveLength(0)
  })

  it.each([401, 429, 500])('a delete that failed with %i can be redone again', async (status) => {
    serverDeletes({ except: ['real-5'], status })

    await redoDeleteTickets(redoEntry())

    expect(boardIds()).toEqual(['kept', 'real-5'])
    expect(showToast.error).toHaveBeenCalledWith('Ticket could not be removed', {
      description: expect.stringMatching(/Press Ctrl\+Y to try again\.$/),
    })
    expect(useUndoStore.getState().redoStack).toHaveLength(1)
  })

  it('skips tickets that are no longer on the board', async () => {
    const entry = redoEntry()
    useBoardStore.getState().removeTicket(PROJECT_ID, 'real-5')

    await redoDeleteTickets(entry)

    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['real-2'])
  })
})

describe('undoPasteTickets', () => {
  const pastedA = createMockTicket({ id: 'server-a', number: 10, title: 'A (copy)' })
  const pastedB = createMockTicket({ id: 'server-b', number: 11, title: 'B (copy)' })

  function pastedEntry(tickets = [pastedA, pastedB]) {
    seedBoard([createMockTicket({ id: 'kept', number: 1 }), ...tickets])
    useUndoStore.getState().pushPaste(
      PROJECT_ID,
      tickets.map((ticket) => ({ ticket, columnId: 'col-1' })),
    )
    return popUndo()
  }

  it('deletes the pasted tickets and keeps their tokens for redo', async () => {
    useUIStore.setState({ activeTicketId: 'server-a' })

    await undoPasteTickets(pastedEntry())

    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['server-a', 'server-b'])
    expect(boardIds()).toEqual(['kept'])
    expect(useUIStore.getState().activeTicketId).toBeNull()
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    const action = redoStack[0].action
    if (action.type !== 'paste') throw new Error('expected a paste entry')
    expect(action.tickets.map((t) => [t.ticket.id, t.undoToken])).toEqual([
      ['server-a', 'fresh-token-1-server-a'],
      ['server-b', 'fresh-token-2-server-b'],
    ])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: '2 pastes undone', description: 'PUNT-10, PUNT-11' }),
    )
  })

  describe('pressed before the server has saved the paste', () => {
    const placeholderA = createMockTicket({
      id: 'ticket-1766000000000-aaa',
      number: 2,
      title: 'A (copy)',
    })
    const placeholderB = createMockTicket({
      id: 'ticket-1766000000000-bbb',
      number: 3,
      title: 'B (copy)',
    })

    /** A paste in flight, as `pasteTickets` leaves it. `finish` is the server answering. */
    function pasteInFlight() {
      let finish!: (saved: boolean) => void
      trackPendingCreates(
        [placeholderA.id, placeholderB.id],
        new Promise((resolve) => {
          finish = (saved) => {
            const board = useBoardStore.getState()
            board.removeTicket(PROJECT_ID, placeholderA.id)
            board.removeTicket(PROJECT_ID, placeholderB.id)
            if (!saved) return resolve(new Map())
            // The paste swaps its placeholders for the saved tickets
            board.addTicket(PROJECT_ID, 'col-1', pastedA)
            board.addTicket(PROJECT_ID, 'col-1', pastedB)
            resolve(
              new Map([
                [placeholderA.id, pastedA],
                [placeholderB.id, pastedB],
              ]),
            )
          }
        }),
      )
      return { entry: pastedEntry([placeholderA, placeholderB]), finish }
    }

    it('waits for the server, then deletes the tickets it saved', async () => {
      const { entry, finish } = pasteInFlight()

      const undoing = undoPasteTickets(entry)
      await new Promise((resolve) => setTimeout(resolve, 0))
      // Nothing can be deleted yet: the server knows no ticket by a placeholder id
      expect(mockBatchDelete).not.toHaveBeenCalled()

      finish(true)
      await undoing

      // The tickets the server created are deleted, not left behind
      expect(mockBatchDelete).toHaveBeenCalledTimes(1)
      expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['server-a', 'server-b'])
      expect(boardIds()).toEqual(['kept'])
      const action = useUndoStore.getState().redoStack[0].action
      if (action.type !== 'paste') throw new Error('expected a paste entry')
      expect(action.tickets.map((t) => t.ticket.id)).toEqual(['server-a', 'server-b'])
    })

    it('has nothing to undo when the paste turned out not to be saved', async () => {
      const { entry, finish } = pasteInFlight()

      const undoing = undoPasteTickets(entry)
      finish(false)
      await undoing

      expect(mockBatchDelete).not.toHaveBeenCalled()
      expect(boardIds()).toEqual(['kept'])
      const { undoStack, redoStack } = useUndoStore.getState()
      expect(undoStack).toHaveLength(0)
      expect(redoStack).toHaveLength(0)
    })
  })

  it('puts back a ticket the server did not delete and keeps its undo', async () => {
    serverDeletes({ except: ['server-b'] })

    await undoPasteTickets(pastedEntry())

    expect(boardIds()).toEqual(['kept', 'server-b'])
    const { undoStack, redoStack } = useUndoStore.getState()
    const undo = undoStack[0].action
    const redo = redoStack[0].action
    if (undo.type !== 'paste' || redo.type !== 'paste') throw new Error('expected pastes')
    expect(undo.tickets.map((t) => t.ticket.id)).toEqual(['server-b'])
    expect(redo.tickets.map((t) => t.ticket.id)).toEqual(['server-a'])
  })
})

describe('redoPasteTickets', () => {
  /** A paste of the two tickets was undone: they are deleted, their tokens are in the entry. */
  function undonePaste() {
    useUndoStore.getState().pushRedo({
      action: {
        type: 'paste',
        tickets: [
          { ticket: second, columnId: 'col-1', undoToken: 'token-2' },
          { ticket: fifth, columnId: 'col-2', undoToken: 'token-5' },
        ],
      },
      timestamp: 1,
      projectId: PROJECT_ID,
    })
    return popRedo()
  }

  it('brings the tickets back from their tokens, as themselves', async () => {
    await redoPasteTickets(undonePaste())

    expect(mockRestore).toHaveBeenCalledWith(PROJECT_ID, ['token-2', 'token-5'])
    expect(boardIds()).toEqual(['kept', 'real-2', 'real-5'])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: '2 tickets pasted', description: 'PUNT-2, PUNT-5' }),
    )
  })

  it('makes the paste undoable again, with the tickets the server restored', async () => {
    await redoPasteTickets(undonePaste())

    const { undoStack, redoStack } = useUndoStore.getState()
    expect(redoStack).toHaveLength(0)
    const action = undoStack[0].action
    if (action.type !== 'paste') throw new Error('expected a paste entry')
    expect(action.tickets.map((t) => [t.ticket.id, t.ticket.title, t.undoToken])).toEqual([
      ['real-2', 'Second (from server)', undefined],
      ['real-5', 'Fifth (from server)', undefined],
    ])
  })

  it('keeps the redo when the server could not be reached', async () => {
    mockRestore.mockRejectedValue(new TicketBatchError('Failed to fetch'))
    const entry = undonePaste()

    await redoPasteTickets(entry)

    expect(boardIds()).toEqual(['kept'])
    expect(showToast.error).toHaveBeenCalledWith(
      '2 tickets could not be pasted',
      expect.objectContaining({
        description: 'Failed to fetch. None of them was saved. Press Ctrl+Y to try again.',
      }),
    )
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toEqual([entry])
  })

  it('drops the redo when the server refuses it for good', async () => {
    mockRestore.mockRejectedValue(
      new TicketBatchError('PUNT-2 cannot be restored: its number is in use', undefined, 409),
    )

    await redoPasteTickets(undonePaste())

    expect(boardIds()).toEqual(['kept'])
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toHaveLength(0)
    expect(redoStack).toHaveLength(0)
  })
})

describe('undoTicketCreate and redoTicketCreate', () => {
  const created = createMockTicket({ id: 'real-9', number: 9, title: 'Created' })

  function createdEntry() {
    seedBoard([createMockTicket({ id: 'kept', number: 1 }), created])
    useUndoStore.getState().pushTicketCreate(PROJECT_ID, created, 'col-1')
    return popUndo()
  }

  it('undo deletes the ticket and keeps the token for redo', async () => {
    await undoTicketCreate(createdEntry())

    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['real-9'])
    expect(boardIds()).toEqual(['kept'])
    const action = useUndoStore.getState().redoStack[0].action
    if (action.type !== 'ticketCreate') throw new Error('expected a ticketCreate entry')
    expect(action.undoToken).toBe('fresh-token-1-real-9')
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: 'Ticket creation undone', description: 'PUNT-9' }),
    )
  })

  it('undo keeps the entry when the server did not delete the ticket', async () => {
    serverDeletes({ except: ['real-9'] })
    const entry = createdEntry()

    await undoTicketCreate(entry)

    expect(boardIds()).toEqual(['kept', 'real-9'])
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(undoStack).toEqual([entry])
    expect(redoStack).toHaveLength(0)
  })

  it('redo brings the ticket back from its token and makes the creation undoable again', async () => {
    serverSnapshots.set('token-9', created)
    await undoTicketCreate(createdEntry())
    const redo = popRedo()
    if (redo.action.type !== 'ticketCreate') throw new Error('expected a ticketCreate entry')
    serverSnapshots.set(redo.action.undoToken as string, created)

    await redoTicketCreate(redo)

    expect(mockRestore).toHaveBeenCalledWith(PROJECT_ID, ['fresh-token-1-real-9'])
    expect(boardIds()).toEqual(['kept', 'real-9'])
    const { undoStack, redoStack } = useUndoStore.getState()
    expect(redoStack).toHaveLength(0)
    const action = undoStack[0].action
    if (action.type !== 'ticketCreate') throw new Error('expected a ticketCreate entry')
    expect(action.ticket.title).toBe('Created (from server)')
    expect(action.undoToken).toBeUndefined()
  })

  it('redo keeps the entry when the server could not be reached, and drops it when refused', async () => {
    const redoEntry = {
      action: {
        type: 'ticketCreate' as const,
        ticket: created,
        columnId: 'col-1',
        undoToken: 'token-9',
      },
      timestamp: 1,
      projectId: PROJECT_ID,
    }

    mockRestore.mockRejectedValueOnce(new TicketBatchError('Failed to fetch'))
    await redoTicketCreate(redoEntry)
    expect(useUndoStore.getState().redoStack).toEqual([redoEntry])
    expect(showToast.error).toHaveBeenLastCalledWith(
      'Ticket could not be created',
      expect.objectContaining({
        description: 'Failed to fetch. It was not saved. Press Ctrl+Y to try again.',
      }),
    )

    useUndoStore.setState({ redoStack: [] })
    mockRestore.mockRejectedValueOnce(
      new TicketBatchError('This undo is not valid', undefined, 400),
    )
    await redoTicketCreate(redoEntry)
    expect(useUndoStore.getState().redoStack).toHaveLength(0)
    expect(boardIds()).toEqual(['kept'])
  })
})
