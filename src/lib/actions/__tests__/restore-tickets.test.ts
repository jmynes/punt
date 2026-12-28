import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { batchCreateTicketsAPI } from '@/hooks/queries/use-tickets'
import { TicketBatchError } from '@/lib/data-provider'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { restoreAttachments, restoreCommentsAndLinks } from '../delete-tickets'
import { redoPasteTickets, redoTicketCreate, undoDeleteTickets } from '../restore-tickets'
import type { TicketRestoreData } from '../types'

vi.mock('@/hooks/queries/use-tickets', () => ({
  batchCreateTicketsAPI: vi.fn(),
}))
vi.mock('@/hooks/queries/use-activity', () => ({
  activityKeys: {
    forTicket: (projectId: string, ticketId: string) => ['activity', projectId, ticketId],
  },
}))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
  getEffectiveDuration: (duration: number) => duration,
}))
vi.mock('@/lib/undo-toast', () => ({
  showUndoRedoToast: vi.fn(),
}))
vi.mock('../delete-tickets', () => ({
  restoreAttachments: vi.fn().mockResolvedValue(undefined),
  restoreCommentsAndLinks: vi.fn().mockResolvedValue(undefined),
}))

const mockBatchCreate = vi.mocked(batchCreateTicketsAPI)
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

/** The server saves every ticket; a restored one keeps its id and number. */
function serverSavesAll() {
  mockBatchCreate.mockImplementation(async (_projectId, toCreate) => {
    const map = new Map<string, TicketWithRelations>()
    toCreate.forEach(({ tempId, columnId, ticketData, restore }, index) => {
      map.set(tempId, {
        ...createMockTicket({
          ...ticketData,
          id: restore?.id ?? `server-${index}`,
          number: restore?.number ?? 100 + index,
          columnId,
        }),
        _activity: { activityIds: [`created-${index}`], groupId: null },
      } as TicketWithRelations)
    })
    return map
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
  serverSavesAll()
})

describe('undoDeleteTickets', () => {
  const queryClient = new QueryClient()
  const restoreData: TicketRestoreData = {
    comments: [
      {
        content: 'note',
        authorId: 'user-1',
        isSystemGenerated: false,
        source: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    links: [],
    activities: [],
  }
  const second = createMockTicket({
    id: 'real-2',
    number: 2,
    title: 'Second',
    environment: 'Production',
    attachments: [
      { id: 'att-1', filename: 'a.png', mimeType: 'image/png', size: 1, url: '/a.png' },
    ],
  } as Partial<TicketWithRelations>)
  const fifth = createMockTicket({ id: 'real-5', number: 5, title: 'Fifth', columnId: 'col-2' })

  /** Two tickets were deleted; the entry is taken off the undo stack as Ctrl+Z does. */
  function deletedEntry() {
    useUndoStore.getState().pushDeletedBatch(PROJECT_ID, [
      { ticket: second, columnId: 'col-1', restoreData },
      { ticket: fifth, columnId: 'col-2' },
    ])
    return popUndo()
  }

  it('shows the tickets again at once, under their own keys', () => {
    const entry = deletedEntry()

    void undoDeleteTickets(entry, queryClient)

    expect(boardIds()).toEqual(['kept', 'real-2', 'real-5'])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: '2 tickets restored', description: 'PUNT-2, PUNT-5' }),
    )
    expect(useUndoStore.getState().redoStack).toEqual([entry])
  })

  it('asks the server, in one request, to restore each ticket under its id and number', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(mockBatchCreate).toHaveBeenCalledTimes(1)
    const [projectId, toCreate] = mockBatchCreate.mock.calls[0]
    expect(projectId).toBe(PROJECT_ID)
    expect(toCreate.map((t) => t.restore)).toEqual([
      { id: 'real-2', number: 2 },
      { id: 'real-5', number: 5 },
    ])
    expect(toCreate.map((t) => t.columnId)).toEqual(['col-1', 'col-2'])
    expect(toCreate[0].ticketData).toMatchObject({ title: 'Second', environment: 'Production' })
  })

  it('keeps the same ids and numbers once the server has answered', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(boardTickets().map((t) => [t.id, t.number])).toEqual([
      ['kept', 1],
      ['real-2', 2],
      ['real-5', 5],
    ])
    expect(showToast.error).not.toHaveBeenCalled()
  })

  it('re-attaches attachments, comments, links and activity to the restored tickets', async () => {
    await undoDeleteTickets(deletedEntry(), queryClient)

    expect(restoreAttachments).toHaveBeenCalledWith(PROJECT_ID, 'real-2', second.attachments)
    expect(restoreCommentsAndLinks).toHaveBeenCalledWith(PROJECT_ID, 'real-2', restoreData, [
      'created-0',
    ])
    expect(restoreCommentsAndLinks).toHaveBeenCalledWith(PROJECT_ID, 'real-5', undefined, [
      'created-1',
    ])
  })

  it('leaves the delete on the redo stack after a successful restore', async () => {
    const entry = deletedEntry()

    await undoDeleteTickets(entry, queryClient)

    expect(useUndoStore.getState().undoStack).toEqual([])
    expect(useUndoStore.getState().redoStack).toEqual([entry])
  })

  describe('when the server refuses the restore', () => {
    beforeEach(() => {
      mockBatchCreate.mockRejectedValue(
        new TicketBatchError('PUNT-5 cannot be restored: its number is in use by another ticket'),
      )
    })

    it('takes every ticket off the board again', async () => {
      await undoDeleteTickets(deletedEntry(), queryClient)

      expect(boardIds()).toEqual(['kept'])
    })

    it('tells the user why, that nothing was restored, and how to retry', async () => {
      await undoDeleteTickets(deletedEntry(), queryClient)

      expect(showToast.dismiss).toHaveBeenCalledWith('optimistic-toast')
      expect(showToast.error).toHaveBeenCalledTimes(1)
      const [title, options] = vi.mocked(showToast.error).mock.calls[0]
      expect(title).toBe('2 tickets could not be restored')
      expect(options?.description).toContain('PUNT-5 cannot be restored')
      expect(options?.description).toContain('Ctrl+Z')
    })

    it('puts the delete back on the undo stack and off the redo stack', async () => {
      const entry = deletedEntry()

      await undoDeleteTickets(entry, queryClient)

      expect(useUndoStore.getState().undoStack).toEqual([entry])
      expect(useUndoStore.getState().redoStack).toEqual([])
    })

    it('restores no comments, links or attachments', async () => {
      await undoDeleteTickets(deletedEntry(), queryClient)

      expect(restoreAttachments).not.toHaveBeenCalled()
      expect(restoreCommentsAndLinks).not.toHaveBeenCalled()
    })

    it('can be retried: a second undo restores the tickets', async () => {
      await undoDeleteTickets(deletedEntry(), queryClient)
      serverSavesAll()

      const retried = popUndo()
      await undoDeleteTickets(retried, queryClient)

      expect(boardIds()).toEqual(['kept', 'real-2', 'real-5'])
      expect(useUndoStore.getState().undoStack).toEqual([])
      expect(useUndoStore.getState().redoStack).toEqual([retried])
    })
  })
})

describe('redoPasteTickets', () => {
  const pasted = [
    createMockTicket({ id: 'real-7', number: 7, title: 'A (copy)' }),
    createMockTicket({ id: 'real-8', number: 8, title: 'B (copy)' }),
  ]

  /** A paste was undone; the entry is taken off the redo stack as Ctrl+Y does. */
  function undonePaste(tickets = pasted) {
    useUndoStore.getState().pushPaste(
      PROJECT_ID,
      tickets.map((ticket) => ({ ticket, columnId: 'col-1' })),
    )
    useUndoStore.getState().pushRedo(popUndo())
    return popRedo()
  }

  it('brings the pasted tickets back under the numbers they had', async () => {
    await redoPasteTickets(undonePaste())

    const [, toCreate] = mockBatchCreate.mock.calls[0]
    expect(mockBatchCreate).toHaveBeenCalledTimes(1)
    expect(toCreate.map((t) => t.restore)).toEqual([
      { id: 'real-7', number: 7 },
      { id: 'real-8', number: 8 },
    ])
    expect(boardTickets().map((t) => [t.id, t.number])).toEqual([
      ['kept', 1],
      ['real-7', 7],
      ['real-8', 8],
    ])
  })

  it('creates new tickets for a paste the server never saved', async () => {
    const neverSaved = [createMockTicket({ id: 'ticket-1700000000000-abc', number: 9, title: 'X' })]

    await redoPasteTickets(undonePaste(neverSaved))

    const [, toCreate] = mockBatchCreate.mock.calls[0]
    expect(toCreate[0].restore).toBeUndefined()
    expect(boardIds()).toEqual(['kept', 'server-0'])
  })

  it('puts the paste on the undo stack with the saved tickets', async () => {
    await redoPasteTickets(undonePaste())

    const { undoStack, redoStack } = useUndoStore.getState()
    expect(redoStack).toEqual([])
    expect(undoStack).toHaveLength(1)
    const action = undoStack[0].action
    expect(action.type === 'paste' && action.tickets.map((t) => t.ticket.id)).toEqual([
      'real-7',
      'real-8',
    ])
  })

  describe('when the server refuses', () => {
    beforeEach(() => {
      mockBatchCreate.mockRejectedValue(new Error('Internal server error'))
    })

    it('removes the tickets and tells the user', async () => {
      await redoPasteTickets(undonePaste())

      expect(boardIds()).toEqual(['kept'])
      expect(showToast.dismiss).toHaveBeenCalledWith('optimistic-toast')
      const [title, options] = vi.mocked(showToast.error).mock.calls[0]
      expect(title).toBe('2 tickets could not be pasted')
      expect(options?.description).toContain('Internal server error')
      expect(options?.description).toContain('Ctrl+Y')
    })

    it('leaves the paste on the redo stack and nothing on the undo stack', async () => {
      const entry = undonePaste()

      await redoPasteTickets(entry)

      expect(useUndoStore.getState().undoStack).toEqual([])
      expect(useUndoStore.getState().redoStack).toEqual([entry])
    })

    it('keeps the undo entries of earlier actions', async () => {
      useUndoStore.getState().pushDeleted(PROJECT_ID, createMockTicket({ id: 'gone' }), 'col-1')
      const entry = undonePaste()

      await redoPasteTickets(entry)

      expect(useUndoStore.getState().undoStack.map((e) => e.action.type)).toEqual(['delete'])
      expect(useUndoStore.getState().redoStack).toEqual([entry])
    })
  })
})

describe('redoTicketCreate', () => {
  const created = createMockTicket({ id: 'real-9', number: 9, title: 'Created' })

  /** A create was undone; the entry is taken off the redo stack as Ctrl+Y does. */
  function undoneCreate(ticket = created) {
    useUndoStore.getState().pushTicketCreate(PROJECT_ID, ticket, 'col-1')
    useUndoStore.getState().pushRedo(popUndo())
    return popRedo()
  }

  it('brings the ticket back under its own id and number', async () => {
    await redoTicketCreate(undoneCreate())

    const [projectId, toCreate] = mockBatchCreate.mock.calls[0]
    expect(projectId).toBe(PROJECT_ID)
    expect(toCreate).toHaveLength(1)
    expect(toCreate[0]).toMatchObject({ columnId: 'col-1', restore: { id: 'real-9', number: 9 } })
    expect(boardTickets().map((t) => [t.id, t.number])).toEqual([
      ['kept', 1],
      ['real-9', 9],
    ])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: 'Ticket created', description: 'PUNT-9' }),
    )
  })

  it('puts the create back on the undo stack', async () => {
    await redoTicketCreate(undoneCreate())

    const { undoStack, redoStack } = useUndoStore.getState()
    expect(redoStack).toEqual([])
    expect(undoStack).toHaveLength(1)
    const action = undoStack[0].action
    expect(action.type === 'ticketCreate' && action.ticket.id).toBe('real-9')
  })

  describe('when the server refuses', () => {
    beforeEach(() => {
      mockBatchCreate.mockRejectedValue(new Error('Internal server error'))
    })

    it('removes the ticket and tells the user instead of only logging it', async () => {
      await redoTicketCreate(undoneCreate())

      expect(boardIds()).toEqual(['kept'])
      expect(showToast.dismiss).toHaveBeenCalledWith('optimistic-toast')
      const [title, options] = vi.mocked(showToast.error).mock.calls[0]
      expect(title).toBe('Ticket could not be created')
      expect(options?.description).toContain('Internal server error')
      expect(options?.description).toContain('Ctrl+Y')
    })

    it('leaves the create on the redo stack and nothing on the undo stack', async () => {
      const entry = undoneCreate()

      await redoTicketCreate(entry)

      expect(useUndoStore.getState().undoStack).toEqual([])
      expect(useUndoStore.getState().redoStack).toEqual([entry])
    })
  })
})
