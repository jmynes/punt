import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { batchDeleteTicketsAPI } from '@/hooks/queries/use-tickets'
import { showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { deleteTickets, prepareTicketsForDelete } from '../delete-tickets'
import { trackPendingCreates } from '../pending-creates'

vi.mock('@/hooks/queries/use-tickets', () => ({ batchDeleteTicketsAPI: vi.fn() }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

const mockBatchDelete = vi.mocked(batchDeleteTicketsAPI)
const PROJECT_ID = 'project-1'

function seedColumns(tickets: TicketWithRelations[]): ColumnWithTickets[] {
  return [{ id: 'col-1', name: 'To Do', order: 0, projectId: PROJECT_ID, tickets }]
}

function boardIds() {
  return useBoardStore
    .getState()
    .getColumns(PROJECT_ID)
    .flatMap((c) => c.tickets.map((t) => t.id))
}

/** The server deletes every ticket except those listed, answering each delete with a token. */
function serverDeletes({ except = [] as string[] } = {}) {
  mockBatchDelete.mockImplementation(async (_projectId, ids) => ({
    succeeded: ids.filter((id) => !except.includes(id)),
    failed: ids.filter((id) => except.includes(id)),
    undoTokens: new Map(
      ids.filter((id) => !except.includes(id)).map((id) => [id, `token-for-${id}`]),
    ),
    errors: new Map(),
  }))
}

describe('prepareTicketsForDelete', () => {
  it('finds selected tickets across columns, attaching their column id', () => {
    const t1 = createMockTicket({ id: 't1', columnId: 'col-1' })
    const t2 = createMockTicket({ id: 't2', columnId: 'col-2' })
    const columns: ColumnWithTickets[] = [
      { id: 'col-1', name: 'A', order: 0, projectId: PROJECT_ID, tickets: [t1] },
      { id: 'col-2', name: 'B', order: 1, projectId: PROJECT_ID, tickets: [t2] },
    ]
    const result = prepareTicketsForDelete(['t1', 't2'], columns)
    expect(result).toEqual([
      { ticket: t1, columnId: 'col-1' },
      { ticket: t2, columnId: 'col-2' },
    ])
  })

  it('returns an empty array when no ids match', () => {
    const columns = seedColumns([createMockTicket({ id: 't1' })])
    expect(prepareTicketsForDelete(['nope'], columns)).toEqual([])
  })
})

describe('deleteTickets', () => {
  let ticket: TicketWithRelations
  let t2: TicketWithRelations

  beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(console, 'debug').mockImplementation(() => {})
    serverDeletes()

    ticket = createMockTicket({ id: 't1', number: 1, columnId: 'col-1' })
    t2 = createMockTicket({ id: 't2', number: 2, columnId: 'col-1' })
    useBoardStore.setState({
      projects: { [PROJECT_ID]: seedColumns([ticket, t2]) },
      _hasHydrated: true,
    })
    useSelectionStore.setState({ selectedTicketIds: new Set(['t1']), copiedTicketIds: [] })
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    useProjectsStore.setState({
      projects: [{ id: PROJECT_ID, key: 'PUNT', name: 'Punt', color: '#3b82f6' }],
    })
  })

  it('fails when given no tickets', async () => {
    const result = await deleteTickets({ projectId: PROJECT_ID, tickets: [] })
    expect(result.success).toBe(false)
    expect(result.error).toBe('No tickets to delete')
    expect(mockBatchDelete).not.toHaveBeenCalled()
  })

  it('removes the ticket, clears selection, and asks the server to delete it', async () => {
    const result = await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket, columnId: 'col-1' }],
    })

    expect(result.success).toBe(true)
    expect(boardIds()).toEqual(['t2'])
    expect(useSelectionStore.getState().selectedTicketIds.size).toBe(0)
    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['t1'])
  })

  it('keeps the undo token of each delete in the undo entry, and nothing else to restore from', async () => {
    await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [
        { ticket, columnId: 'col-1' },
        { ticket: t2, columnId: 'col-1' },
      ],
    })

    const [entry] = useUndoStore.getState().undoStack
    expect(entry.action).toEqual({
      type: 'delete',
      tickets: [
        { ticket, columnId: 'col-1', undoToken: 'token-for-t1' },
        { ticket: t2, columnId: 'col-1', undoToken: 'token-for-t2' },
      ],
    })
  })

  it('makes no request other than the deletes (nothing is collected for undo beforehand)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    await deleteTickets({ projectId: PROJECT_ID, tickets: [{ ticket, columnId: 'col-1' }] })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(mockBatchDelete).toHaveBeenCalledTimes(1)
  })

  it('puts every ticket back and reports failure when the server deletes none', async () => {
    serverDeletes({ except: ['t1'] })

    const result = await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket, columnId: 'col-1' }],
    })

    expect(result.success).toBe(false)
    expect(result.error).toBe('API error')
    expect(showToast.error).toHaveBeenCalledWith('Failed to delete ticket(s)')
    expect(boardIds()).toContain('t1')
    expect(useUndoStore.getState().undoStack).toHaveLength(0)
  })

  it('puts back only the tickets the server did not delete, and can undo the others', async () => {
    serverDeletes({ except: ['t2'] })

    const result = await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [
        { ticket, columnId: 'col-1' },
        { ticket: t2, columnId: 'col-1' },
      ],
    })

    expect(result.success).toBe(true)
    expect(result.deletedTickets).toEqual([{ ticket, columnId: 'col-1' }])
    // t2 is still on the server, so it is back on the board; t1 is gone
    expect(boardIds()).toEqual(['t2'])
    expect(showToast.error).toHaveBeenCalledWith('1 of 2 tickets could not be deleted')
    const [entry] = useUndoStore.getState().undoStack
    expect(entry.action).toEqual({
      type: 'delete',
      tickets: [{ ticket, columnId: 'col-1', undoToken: 'token-for-t1' }],
    })
  })

  it('holds the undo lock until the server has answered, then releases it', async () => {
    let finish!: () => void
    mockBatchDelete.mockImplementation(
      (_projectId, ids) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              succeeded: ids,
              failed: [],
              undoTokens: new Map([[ids[0], 'token']]),
              errors: new Map(),
            })
        }),
    )

    const deleting = deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket, columnId: 'col-1' }],
    })
    await vi.waitFor(() => expect(mockBatchDelete).toHaveBeenCalled())

    // A Ctrl+Z pressed now cannot run: the delete has no undo entry yet, so it
    // would undo whatever came before
    expect(useUndoStore.getState().isProcessing).toBe(true)
    expect(useUndoStore.getState().tryStartProcessing()).toBe(false)
    expect(useUndoStore.getState().undoStack).toHaveLength(0)

    finish()
    await deleting

    expect(useUndoStore.getState().isProcessing).toBe(false)
    expect(useUndoStore.getState().undoStack).toHaveLength(1)
  })

  it('leaves the lock alone when an undo or redo already holds it', async () => {
    useUndoStore.setState({ isProcessing: true })

    await deleteTickets({ projectId: PROJECT_ID, tickets: [{ ticket, columnId: 'col-1' }] })

    expect(useUndoStore.getState().isProcessing).toBe(true)
  })

  it('waits for a ticket that is still being created and deletes the saved ticket', async () => {
    const placeholder = createMockTicket({ id: 'ticket-1766000000000-abc', number: 3 })
    const saved = createMockTicket({ id: 'server-3', number: 7, columnId: 'col-1' })
    useBoardStore.setState({
      projects: { [PROJECT_ID]: seedColumns([ticket, placeholder]) },
      _hasHydrated: true,
    })
    let finishCreate!: () => void
    trackPendingCreates(
      [placeholder.id],
      new Promise((resolve) => {
        finishCreate = () => {
          // The paste swaps the placeholder for the saved ticket when the server answers
          useBoardStore.getState().removeTicket(PROJECT_ID, placeholder.id)
          useBoardStore.getState().addTicket(PROJECT_ID, 'col-1', saved)
          resolve(new Map([[placeholder.id, saved]]))
        }
      }),
    )

    const deleting = deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket: placeholder, columnId: 'col-1' }],
    })
    await Promise.resolve()
    // Nothing is sent for the placeholder: the server does not know it
    expect(mockBatchDelete).not.toHaveBeenCalled()

    finishCreate()
    await deleting

    expect(mockBatchDelete).toHaveBeenCalledWith(PROJECT_ID, ['server-3'])
    expect(boardIds()).toEqual(['t1'])
    const [entry] = useUndoStore.getState().undoStack
    expect(entry.action).toEqual({
      type: 'delete',
      tickets: [{ ticket: saved, columnId: 'col-1', undoToken: 'token-for-server-3' }],
    })
  })

  it('shows a singular toast for one ticket and a plural toast for many', async () => {
    await deleteTickets({ projectId: PROJECT_ID, tickets: [{ ticket, columnId: 'col-1' }] })
    expect(showUndoRedoToast).toHaveBeenLastCalledWith(
      'error',
      expect.objectContaining({ title: 'Ticket deleted', description: 'PUNT-1' }),
    )

    await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [
        { ticket, columnId: 'col-1' },
        { ticket: t2, columnId: 'col-1' },
      ],
    })
    expect(showUndoRedoToast).toHaveBeenLastCalledWith(
      'error',
      expect.objectContaining({ title: '2 tickets deleted', description: 'PUNT-1, PUNT-2' }),
    )
  })

  it('invokes onComplete on both success and failure', async () => {
    const onComplete = vi.fn()
    await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket, columnId: 'col-1' }],
      onComplete,
    })
    expect(onComplete).toHaveBeenCalledTimes(1)

    serverDeletes({ except: ['t1'] })
    await deleteTickets({
      projectId: PROJECT_ID,
      tickets: [{ ticket, columnId: 'col-1' }],
      onComplete,
    })
    expect(onComplete).toHaveBeenCalledTimes(2)
  })
})
