import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { apiFetch } from '@/lib/base-path'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import { buildColumnRestoreUpdates } from '../column-restore'
import { moveTickets, reorderTickets } from '../ticket-actions'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/demo/demo-storage', () => ({ demoStorage: { updateTicket: vi.fn() } }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

const PROJECT_ID = 'project-1'

function column(id: string, tickets: Array<[id: string, order: number]>): ColumnWithTickets {
  return {
    id,
    name: id,
    order: 0,
    projectId: PROJECT_ID,
    tickets: tickets.map(([ticketId, order]) =>
      createMockTicket({ id: ticketId, columnId: id, order, projectId: PROJECT_ID }),
    ),
  } as ColumnWithTickets
}

describe('buildColumnRestoreUpdates', () => {
  const before = [
    column('todo', [
      ['a', 3],
      ['b', 7],
      ['c', 12],
    ]),
    column('doing', [
      ['x', 0],
      ['y', 1],
    ]),
    column('done', [['z', 5]]),
  ]
  // b and c were dropped at the top of "doing"
  const after = [
    column('todo', [['a', 0]]),
    column('doing', [
      ['b', 0],
      ['c', 1],
      ['x', 2],
      ['y', 3],
    ]),
    column('done', [['z', 9]]),
  ]
  const moves = [
    { ticketId: 'c', fromColumnId: 'todo', toColumnId: 'doing' },
    { ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' },
  ]

  it('restores column, order and resolution of the moved tickets, in move order', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    expect(updates.slice(0, 2)).toEqual([
      {
        ticketId: 'c',
        updates: { columnId: 'todo', order: 12, resolution: null, resolvedAt: null },
      },
      {
        ticketId: 'b',
        updates: { columnId: 'todo', order: 7, resolution: null, resolvedAt: null },
      },
    ])
  })

  it('restores the order of tickets the move shifted in the touched columns', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    expect(updates.slice(2)).toEqual([
      { ticketId: 'a', updates: { order: 3 } },
      { ticketId: 'x', updates: { order: 0 } },
      { ticketId: 'y', updates: { order: 1 } },
    ])
  })

  it('leaves tickets in untouched columns alone even when their order differs', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    expect(updates.map((u) => u.ticketId)).not.toContain('z')
  })

  it('skips tickets that are not on the board any more', () => {
    const withoutX = after.map((col) =>
      col.id === 'doing' ? { ...col, tickets: col.tickets.filter((t) => t.id !== 'x') } : col,
    )

    const updates = buildColumnRestoreUpdates(before, withoutX, moves)

    expect(updates.map((u) => u.ticketId)).toEqual(['c', 'b', 'a', 'y'])
  })

  it('writes nothing for unmoved tickets whose position is unchanged', () => {
    const updates = buildColumnRestoreUpdates(before, before, [])

    expect(updates).toEqual([])
  })
})

/**
 * End to end at module level: the real move/reorder actions register the undo
 * entry, and the restore plan built from that entry is what undo/redo write.
 */
describe('restore plan for the undo entry of a real move', () => {
  const tabId = 'tab-1'

  /** The order values are deliberately not 0..n-1: undo has to restore them exactly. */
  function seedBoard() {
    const columns = [
      column('col-todo', [
        ['a', 3],
        ['b', 7],
        ['c', 12],
        ['d', 20],
        ['e', 21],
        ['f', 30],
      ]),
      column('col-doing', [
        ['x', 0],
        ['y', 1],
      ]),
    ]
    useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
  }

  /** What the server holds per ticket after the plan is written. */
  function written(updates: ReturnType<typeof buildColumnRestoreUpdates>) {
    return Object.fromEntries(
      updates.map(({ ticketId, updates: { columnId, order } }) => [
        ticketId,
        columnId === undefined ? { order } : { columnId, order },
      ]),
    )
  }

  function lastMoveEntry() {
    const entry = useUndoStore.getState().undoStack.at(-1)
    if (entry?.action.type !== 'move') throw new Error('expected a move entry')
    const { originalColumns, afterColumns, moves } = entry.action
    if (!originalColumns || !afterColumns) throw new Error('expected column snapshots')
    return { originalColumns, afterColumns, moves }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }))
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    seedBoard()
  })

  it('undo of a multi-card move restores every card to its exact column and order', async () => {
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: ['b', 'c', 'd', 'e'],
      toColumnId: 'col-doing',
      toIndex: 0,
      tabId,
    })
    const { originalColumns, moves } = lastMoveEntry()
    const boardAfterMove = useBoardStore.getState().getColumns(PROJECT_ID)

    const plan = written(buildColumnRestoreUpdates(originalColumns, boardAfterMove, moves))

    expect(plan).toEqual({
      b: { columnId: 'col-todo', order: 7 },
      c: { columnId: 'col-todo', order: 12 },
      d: { columnId: 'col-todo', order: 20 },
      e: { columnId: 'col-todo', order: 21 },
      // Cards left behind were renumbered locally and get their order back
      a: { order: 3 },
      f: { order: 30 },
      // Cards the drop pushed down in the target column get their order back
      x: { order: 0 },
      y: { order: 1 },
    })
  })

  it('redo of a multi-card move writes the column and order the move produced', async () => {
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: ['b', 'c', 'd', 'e'],
      toColumnId: 'col-doing',
      toIndex: 0,
      tabId,
    })
    const { originalColumns, afterColumns, moves } = lastMoveEntry()

    // After undo the board is back at the original snapshot
    const plan = written(buildColumnRestoreUpdates(afterColumns, originalColumns, moves))

    expect(plan).toMatchObject({
      b: { columnId: 'col-doing', order: 0 },
      c: { columnId: 'col-doing', order: 1 },
      d: { columnId: 'col-doing', order: 2 },
      e: { columnId: 'col-doing', order: 3 },
      x: { order: 4 },
      y: { order: 5 },
    })
  })

  it('undo of a reorder within a column restores the previous order values', async () => {
    await reorderTickets({
      projectId: PROJECT_ID,
      columnId: 'col-todo',
      ticketIds: ['f'],
      targetIndex: 0,
      tabId,
    })
    const { originalColumns, moves } = lastMoveEntry()
    const boardAfterReorder = useBoardStore.getState().getColumns(PROJECT_ID)

    const plan = written(buildColumnRestoreUpdates(originalColumns, boardAfterReorder, moves))

    expect(plan).toEqual({
      f: { columnId: 'col-todo', order: 30 },
      a: { order: 3 },
      b: { order: 7 },
      c: { order: 12 },
      d: { order: 20 },
      e: { order: 21 },
    })
  })
})
