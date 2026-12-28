import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { batchCreateTicketsAPI } from '@/hooks/queries/use-tickets'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { pasteTickets } from '../paste-tickets'
import { hasPendingCreate, settlePendingCreates } from '../pending-creates'

vi.mock('@/hooks/queries/use-tickets', () => ({
  batchCreateTicketsAPI: vi.fn(),
}))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))
vi.mock('@/lib/undo-toast', () => ({
  showUndoRedoToast: vi.fn(),
}))

const mockBatchCreate = vi.mocked(batchCreateTicketsAPI)
const PROJECT_ID = 'project-1'

function seedColumns(tickets: TicketWithRelations[]): ColumnWithTickets[] {
  return [
    { id: 'col-1', name: 'To Do', order: 0, projectId: PROJECT_ID, tickets },
    { id: 'col-2', name: 'Done', order: 1, projectId: PROJECT_ID, tickets: [] },
  ]
}

describe('pasteTickets', () => {
  let columns: ColumnWithTickets[]
  let original: TicketWithRelations

  beforeEach(() => {
    vi.clearAllMocks()
    original = createMockTicket({ id: 'ticket-1', number: 1, columnId: 'col-1', title: 'Original' })
    columns = seedColumns([original])

    useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
    useSelectionStore.setState({ selectedTicketIds: new Set(), copiedTicketIds: [] })
    useUndoStore.setState({ undoStack: [], redoStack: [] })
    useUIStore.setState({ activeTicketId: null })
    useProjectsStore.setState({
      projects: [{ id: PROJECT_ID, key: 'PUNT', name: 'Punt', color: '#3b82f6' }],
    })
    // Default: API echoes back a server ticket per temp id
    mockBatchCreate.mockResolvedValue(new Map())
  })

  describe('validation', () => {
    it('fails when there are no copied IDs', () => {
      const result = pasteTickets({ projectId: PROJECT_ID, columns })
      expect(result.success).toBe(false)
      expect(result.error).toBe('No tickets to paste')
    })

    it('fails when copied IDs match no ticket in the columns', () => {
      const result = pasteTickets({
        projectId: PROJECT_ID,
        columns,
        copiedIds: ['does-not-exist'],
      })
      expect(result.success).toBe(false)
      expect(result.error).toBe('Could not find copied tickets')
    })

    it('falls back to the selection store copied IDs when none are passed', () => {
      useSelectionStore.setState({ copiedTicketIds: ['ticket-1'] })
      const result = pasteTickets({ projectId: PROJECT_ID, columns })
      expect(result.success).toBe(true)
      expect(result.newTickets).toHaveLength(1)
    })
  })

  describe('optimistic update (synchronous)', () => {
    it('adds a copy with an incremented number and "(copy)" suffix', () => {
      const result = pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })

      expect(result.success).toBe(true)
      const pasted = result.newTickets[0].ticket
      expect(pasted.title).toBe('Original (copy)')
      expect(pasted.number).toBe(2) // max existing (1) + 1
      expect(pasted.id).not.toBe('ticket-1') // fresh temp id

      // Board reflects the optimistic add in the same column
      const col1 = useBoardStore.getState().getColumns(PROJECT_ID)[0]
      expect(col1.tickets.map((t) => t.id)).toContain(pasted.id)
    })

    it('registers an undo entry for the paste', () => {
      pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      const stack = useUndoStore.getState().undoStack
      expect(stack).toHaveLength(1)
      expect(stack[0].action.type).toBe('paste')
    })

    it('selects only the newly pasted tickets, clearing prior selection', () => {
      useSelectionStore.setState({ selectedTicketIds: new Set(['some-old-id']) })
      const result = pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })

      const selected = useSelectionStore.getState().selectedTicketIds
      expect(selected.has('some-old-id')).toBe(false)
      expect(selected.has(result.newTickets[0].ticket.id)).toBe(true)
    })

    it('shows an undo/redo toast', () => {
      pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      expect(showUndoRedoToast).toHaveBeenCalledWith(
        'success',
        expect.objectContaining({
          title: 'Ticket pasted',
        }),
      )
    })

    it('pluralizes the toast title for multiple tickets', () => {
      const second = createMockTicket({ id: 'ticket-2', number: 2, columnId: 'col-1' })
      columns = seedColumns([original, second])
      useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })

      pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1', 'ticket-2'] })
      expect(showUndoRedoToast).toHaveBeenCalledWith(
        'success',
        expect.objectContaining({
          title: '2 tickets pasted',
        }),
      )
    })

    it('opens the drawer for a single paste when enabled', () => {
      const result = pasteTickets({
        projectId: PROJECT_ID,
        columns,
        copiedIds: ['ticket-1'],
        openSinglePastedTicket: true,
      })
      expect(useUIStore.getState().activeTicketId).toBe(result.newTickets[0].ticket.id)
    })

    it('does not open the drawer when openSinglePastedTicket is false', () => {
      pasteTickets({
        projectId: PROJECT_ID,
        columns,
        copiedIds: ['ticket-1'],
        openSinglePastedTicket: false,
      })
      expect(useUIStore.getState().activeTicketId).toBeNull()
    })

    it('invokes the onComplete callback', () => {
      const onComplete = vi.fn()
      pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'], onComplete })
      expect(onComplete).toHaveBeenCalledTimes(1)
    })
  })

  describe('persistence (asynchronous)', () => {
    it('replaces the optimistic temp ticket with the server ticket', async () => {
      // Build the server response dynamically from the temp ids the action generated.
      mockBatchCreate.mockImplementation(async (_projectId, toCreate) => {
        const map = new Map<string, TicketWithRelations>()
        for (const { tempId, columnId } of toCreate) {
          map.set(tempId, createMockTicket({ id: `server-${tempId}`, number: 2, columnId }))
        }
        return map
      })

      const result = pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      const tempId = result.newTickets[0].ticket.id

      await vi.waitFor(() => {
        const ids = useBoardStore
          .getState()
          .getColumns(PROJECT_ID)
          .flatMap((c) => c.tickets.map((t) => t.id))
        expect(ids).toContain(`server-${tempId}`)
        expect(ids).not.toContain(tempId)
      })
    })

    it('sends all pasted tickets in one request, in the order they were copied', async () => {
      const others = ['B', 'C'].map((title, i) =>
        createMockTicket({ id: `ticket-${i + 2}`, number: i + 2, columnId: 'col-1', title }),
      )
      columns = seedColumns([original, ...others])
      useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })

      pasteTickets({
        projectId: PROJECT_ID,
        columns,
        copiedIds: ['ticket-3', 'ticket-1', 'ticket-2'],
      })

      expect(mockBatchCreate).toHaveBeenCalledTimes(1)
      const [projectId, toCreate] = mockBatchCreate.mock.calls[0]
      expect(projectId).toBe(PROJECT_ID)
      expect(toCreate.map((t) => t.ticketData.title)).toEqual([
        'C (copy)',
        'Original (copy)',
        'B (copy)',
      ])
      // A paste makes new tickets: it asks for no id, number or date
      for (const item of toCreate) {
        expect(Object.keys(item).sort()).toEqual(['columnId', 'tempId', 'ticketData'])
        expect(item.ticketData).not.toHaveProperty('id')
        expect(item.ticketData).not.toHaveProperty('number')
        expect(item.ticketData).not.toHaveProperty('createdAt')
      }
    })

    it('registers the tickets as being created until the server has answered', async () => {
      let answer!: (saved: Map<string, TicketWithRelations>) => void
      mockBatchCreate.mockImplementation(
        () =>
          new Promise((resolve) => {
            answer = resolve
          }),
      )

      const result = pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      const tempId = result.newTickets[0].ticket.id

      // An undo or delete pressed now can wait for the saved ticket
      expect(hasPendingCreate(tempId)).toBe(true)
      const waiting = settlePendingCreates([tempId])

      const saved = createMockTicket({ id: 'server-1', number: 2, columnId: 'col-1' })
      answer(new Map([[tempId, saved]]))

      expect((await waiting).get(tempId)).toBe(saved)
      expect(hasPendingCreate(tempId)).toBe(false)
    })

    it('settles a pending ticket as not saved when the server refuses the paste', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      mockBatchCreate.mockRejectedValue(new Error('Internal server error'))

      const result = pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      const tempId = result.newTickets[0].ticket.id

      expect((await settlePendingCreates([tempId])).get(tempId)).toBeNull()
    })

    it('names no ticket number until the server has assigned one', async () => {
      vi.mocked(showUndoRedoToast).mockReturnValue('pasted-toast')
      // The board's highest number is 1, but numbers 2..8 were used and deleted
      mockBatchCreate.mockImplementation(async (_projectId, toCreate) => {
        const map = new Map<string, TicketWithRelations>()
        for (const { tempId, columnId } of toCreate) {
          map.set(tempId, createMockTicket({ id: `server-${tempId}`, number: 9, columnId }))
        }
        return map
      })

      pasteTickets({ projectId: PROJECT_ID, columns, copiedIds: ['ticket-1'] })
      // Highest on the board + 1 would be PUNT-2: a guess, and here a wrong one
      expect(vi.mocked(showUndoRedoToast).mock.calls[0][1].description).toBe('Saving…')

      await vi.waitFor(() => {
        expect(showUndoRedoToast).toHaveBeenCalledTimes(2)
      })
      expect(vi.mocked(showUndoRedoToast).mock.calls[1][1]).toMatchObject({
        id: 'pasted-toast',
        title: 'Ticket pasted',
        description: 'PUNT-9',
      })
      const entry = useUndoStore.getState().undoStack[0]
      expect(entry.action.type === 'paste' && entry.action.tickets[0].ticket.number).toBe(9)
    })

    describe('when the server refuses the paste', () => {
      const boardTitles = () =>
        useBoardStore
          .getState()
          .getColumns(PROJECT_ID)
          .flatMap((c) => c.tickets.map((t) => t.title))

      beforeEach(() => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const others = ['B', 'C', 'D'].map((title, i) =>
          createMockTicket({ id: `ticket-${i + 2}`, number: i + 2, columnId: 'col-1', title }),
        )
        columns = seedColumns([original, ...others])
        useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
        vi.mocked(showUndoRedoToast).mockReturnValue('pasted-toast')
        mockBatchCreate.mockRejectedValue(new Error('Internal server error'))
      })

      const pasteFour = () =>
        pasteTickets({
          projectId: PROJECT_ID,
          columns,
          copiedIds: ['ticket-1', 'ticket-2', 'ticket-3', 'ticket-4'],
        })

      it('removes every optimistic row', async () => {
        pasteFour()
        expect(boardTitles()).toHaveLength(8) // all four copies shown optimistically

        await vi.waitFor(() => {
          expect(boardTitles().sort()).toEqual(['B', 'C', 'D', 'Original'])
        })
      })

      it('tells the user nothing was pasted and takes back the success toast', async () => {
        pasteFour()

        await vi.waitFor(() => {
          expect(showToast.error).toHaveBeenCalledWith(
            '4 tickets could not be pasted',
            expect.objectContaining({
              description: expect.stringContaining('Internal server error'),
            }),
          )
        })
        expect(showToast.dismiss).toHaveBeenCalledWith('pasted-toast')
      })

      it('leaves no undo entry for tickets that were never created', async () => {
        pasteFour()
        expect(useUndoStore.getState().undoStack).toHaveLength(1)

        await vi.waitFor(() => expect(showToast.error).toHaveBeenCalled())

        expect(useUndoStore.getState().undoStack).toEqual([])
        expect(useUndoStore.getState().redoStack).toEqual([])
      })

      it('keeps the undo entries of earlier actions', async () => {
        useUndoStore.getState().pushDeleted(PROJECT_ID, original, 'col-1')
        pasteFour()

        await vi.waitFor(() => expect(showToast.error).toHaveBeenCalled())

        const stack = useUndoStore.getState().undoStack
        expect(stack.map((e) => e.action.type)).toEqual(['delete'])
      })

      it('leaves none of the removed tickets selected and closes their drawer', async () => {
        const result = pasteFour()
        useUIStore.setState({ activeTicketId: result.newTickets[0].ticket.id })

        await vi.waitFor(() => expect(showToast.error).toHaveBeenCalled())

        expect(useSelectionStore.getState().selectedTicketIds.size).toBe(0)
        expect(useUIStore.getState().activeTicketId).toBeNull()
      })

      it('keeps the copied tickets on the clipboard so the paste can be repeated', async () => {
        useSelectionStore.setState({ copiedTicketIds: ['ticket-1', 'ticket-2'] })
        pasteTickets({ projectId: PROJECT_ID, columns })

        await vi.waitFor(() => expect(showToast.error).toHaveBeenCalled())

        expect(useSelectionStore.getState().getCopiedIds()).toEqual(['ticket-1', 'ticket-2'])
      })
    })
  })
})
