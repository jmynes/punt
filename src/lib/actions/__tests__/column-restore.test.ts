import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { placeTicketsInColumns, useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'
import {
  buildColumnRestoreUpdates,
  type ColumnRestoreUpdate,
  changedPositions,
  copyColumns,
  restoreTicketPlaces,
} from '../column-restore'
import { moveTickets, reorderTickets } from '../ticket-actions'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/demo/demo-storage', () => ({ demoStorage: { updateTicket: vi.fn() } }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/queries/use-tickets', () => ({ updateTicketAPI: vi.fn() }))

const PROJECT_ID = 'project-1'

function column(
  id: string,
  tickets: Array<[id: string, order: number]>,
  order = 0,
): ColumnWithTickets {
  return {
    id,
    name: id,
    order,
    projectId: PROJECT_ID,
    tickets: tickets.map(([ticketId, ticketOrder]) =>
      createMockTicket({ id: ticketId, columnId: id, order: ticketOrder, projectId: PROJECT_ID }),
    ),
  } as ColumnWithTickets
}

/** Each column's ticket ids, top to bottom. */
function layout(columns: ColumnWithTickets[]) {
  return Object.fromEntries(columns.map((col) => [col.id, col.tickets.map((t) => t.id)]))
}

/**
 * What the server does with the requests: each is one placement, applied to
 * the result of the one before (PATCH /tickets/[ticketId] with a neighbour).
 */
function applyOnServer(board: ColumnWithTickets[], updates: ColumnRestoreUpdate[]) {
  return updates.reduce(
    (columns, { ticketId, updates: fields, position }) =>
      placeTicketsInColumns(columns, [
        { ticketIds: [ticketId], columnId: fields.columnId, ...position },
      ]),
    board,
  )
}

describe('buildColumnRestoreUpdates', () => {
  // Ranks run through the project: todo holds 0..2, doing 3..4, done 5
  const before = [
    column('todo', [
      ['a', 0],
      ['b', 1],
      ['c', 2],
    ]),
    column('doing', [
      ['x', 3],
      ['y', 4],
    ]),
    column('done', [['z', 5]]),
  ]
  // b and c were dropped at the top of "doing"
  const after = [
    column('todo', [['a', 0]]),
    column('doing', [
      ['b', 1],
      ['c', 2],
      ['x', 3],
      ['y', 4],
    ]),
    column('done', [['z', 5]]),
  ]
  const moves = [
    { ticketId: 'c', fromColumnId: 'todo', toColumnId: 'doing' },
    { ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' },
  ]

  it('sends each moved ticket to its column, next to the ticket it sat below, top first', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    expect(updates).toEqual([
      {
        ticketId: 'b',
        updates: { columnId: 'todo', resolution: null, resolvedAt: null },
        position: { afterTicketId: 'a' },
      },
      {
        ticketId: 'c',
        updates: { columnId: 'todo', resolution: null, resolvedAt: null },
        position: { afterTicketId: 'b' },
      },
    ])
  })

  it('never writes a position number: the server computes them', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    for (const { updates: fields } of updates) {
      expect(fields).not.toHaveProperty('order')
    }
  })

  it('sends nothing for the tickets the move only shifted', () => {
    const updates = buildColumnRestoreUpdates(before, after, moves)

    expect(updates.map((u) => u.ticketId)).toEqual(['b', 'c'])
  })

  it('brings the board back to the snapshot when the server applies the requests', () => {
    const restored = applyOnServer(after, buildColumnRestoreUpdates(before, after, moves))

    expect(layout(restored)).toEqual(layout(before))
    expect(changedPositions(restored, before)).toEqual([])
  })

  it('names the ticket below when the moved ticket was at the very top', () => {
    const moved = [
      column('todo', [
        ['b', 0],
        ['c', 1],
      ]),
      column('doing', [
        ['a', 2],
        ['x', 3],
        ['y', 4],
      ]),
      column('done', [['z', 5]]),
    ]

    const updates = buildColumnRestoreUpdates(before, moved, [
      { ticketId: 'a', fromColumnId: 'todo', toColumnId: 'doing' },
    ])

    expect(updates).toEqual([
      {
        ticketId: 'a',
        updates: { columnId: 'todo', resolution: null, resolvedAt: null },
        position: { beforeTicketId: 'b' },
      },
    ])
    expect(layout(applyOnServer(moved, updates))).toEqual(layout(before))
  })

  it('does not name a neighbour that is not on the board any more', () => {
    // a was deleted after the move
    const withoutA = after.map((col) => ({
      ...col,
      tickets: col.tickets.filter((t) => t.id !== 'a'),
    }))

    const updates = buildColumnRestoreUpdates(before, withoutA, moves)

    // b was below a: with a gone it goes above the first ticket that did not move
    expect(updates.map((u) => [u.ticketId, u.position])).toEqual([
      ['b', { beforeTicketId: 'x' }],
      ['c', { afterTicketId: 'b' }],
    ])
  })

  it('does not name a neighbour the server has not saved yet', () => {
    const withPasted = [
      column('todo', [
        ['ticket-1700000000000-abc', 0],
        ['b', 1],
      ]),
      column('doing', [['x', 2]]),
    ]
    const moved = [
      column('todo', [['ticket-1700000000000-abc', 0]]),
      column('doing', [
        ['x', 1],
        ['b', 2],
      ]),
    ]

    const updates = buildColumnRestoreUpdates(withPasted, moved, [
      { ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' },
    ])

    expect(updates.map((u) => u.position)).toEqual([{ beforeTicketId: 'x' }])
  })

  it('carries the resolution the ticket had in the snapshot', () => {
    const resolvedAt = new Date('2026-03-01T10:00:00Z')
    const doneBefore = before.map((col) =>
      col.id === 'done'
        ? {
            ...col,
            tickets: col.tickets.map((t) => ({ ...t, resolution: "Won't Fix", resolvedAt })),
          }
        : col,
    )
    const reopened = [
      column('todo', [
        ['a', 0],
        ['b', 1],
        ['c', 2],
        ['z', 3],
      ]),
      column('doing', [
        ['x', 4],
        ['y', 5],
      ]),
      column('done', []),
    ]

    const updates = buildColumnRestoreUpdates(doneBefore, reopened, [
      { ticketId: 'z', fromColumnId: 'done', toColumnId: 'todo' },
    ])

    expect(updates).toEqual([
      {
        ticketId: 'z',
        updates: { columnId: 'done', resolution: "Won't Fix", resolvedAt },
        position: { afterTicketId: 'y' },
      },
    ])
  })

  it('sends nothing when no ticket moved', () => {
    expect(buildColumnRestoreUpdates(before, before, [])).toEqual([])
  })

  it('leaves out a moved ticket that was deleted since', () => {
    const withoutC = after.map((col) => ({
      ...col,
      tickets: col.tickets.filter((t) => t.id !== 'c'),
    }))

    const updates = buildColumnRestoreUpdates(before, withoutC, moves)

    expect(updates.map((u) => u.ticketId)).toEqual(['b'])
  })

  it('leaves out a moved ticket whose column was deleted since', () => {
    const withoutTodo = after.filter((col) => col.id !== 'todo')

    expect(buildColumnRestoreUpdates(before, withoutTodo, moves)).toEqual([])
  })

  it('leaves the resolution alone when the ticket stays in its column', () => {
    // A reorder inside "doing": x went from the top to the bottom
    const reordered = [
      column('todo', [
        ['a', 0],
        ['b', 1],
        ['c', 2],
      ]),
      column('doing', [
        ['y', 3],
        ['x', 4],
      ]),
      column('done', [['z', 5]]),
    ]

    const updates = buildColumnRestoreUpdates(before, reordered, [{ ticketId: 'x' }])

    expect(updates).toEqual([
      { ticketId: 'x', updates: { columnId: 'doing' }, position: { afterTicketId: 'c' } },
    ])
  })

  it('names the nearest neighbour that still exists, past tickets created and deleted since', () => {
    // After the move: a was deleted, n was created in "todo", x moved to "done"
    const later = [
      column('todo', [['n', 6]]),
      column('doing', [
        ['b', 1],
        ['c', 2],
        ['y', 4],
      ]),
      column('done', [
        ['x', 3],
        ['z', 5],
      ]),
    ]

    const updates = buildColumnRestoreUpdates(before, later, moves)
    const restored = applyOnServer(later, updates)

    // b and c are back in "todo", in their order; nobody else changed column
    expect(layout(restored)).toEqual({ todo: ['b', 'c', 'n'], doing: ['y'], done: ['x', 'z'] })
    expect(updates.map((u) => [u.ticketId, u.position])).toEqual([
      ['b', { beforeTicketId: 'x' }],
      ['c', { afterTicketId: 'b' }],
    ])
  })
})

/**
 * End to end at module level: the real move/reorder actions register the undo
 * entry, and the requests built from that entry are what undo/redo send. The
 * server's answer is modelled by the shared position rule.
 */
describe('restore requests for the undo entry of a real move', () => {
  const tabId = 'tab-1'

  /** Ranks with gaps and a tie, as a board written by older versions has them. */
  function seedBoard() {
    const columns = [
      column(
        'col-todo',
        [
          ['a', 3],
          ['b', 7],
          ['c', 12],
          ['d', 20],
          ['e', 21],
          ['f', 30],
        ],
        0,
      ),
      column(
        'col-doing',
        [
          ['x', 0],
          ['y', 1],
        ],
        1,
      ),
    ]
    useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
  }

  function lastMoveEntry() {
    const entry = useUndoStore.getState().undoStack.at(-1)
    if (entry?.action.type !== 'move') throw new Error('expected a move entry')
    const { placesBefore, placesAfter, moves } = entry.action
    if (!placesBefore || !placesAfter) throw new Error('expected the places of the board')
    // The entry holds who sat where; the test also wants the boards themselves
    return { placesBefore, placesAfter, originalColumns, afterColumns: board(), moves }
  }

  /** The board before the action of the test (the seed) */
  let originalColumns: ColumnWithTickets[]
  const board = () => copyColumns(useBoardStore.getState().getColumns(PROJECT_ID))

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockResolvedValue(new Response(null, { status: 200 }))
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    seedBoard()
    originalColumns = board()
  })

  it('undo of a multi-card move puts every card back in its column and place', async () => {
    // Selected out of display order
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: ['e', 'b', 'd', 'c'],
      toColumnId: 'col-doing',
      toIndex: 1,
      tabId,
    })
    const { placesBefore, moves } = lastMoveEntry()
    const boardAfterMove = useBoardStore.getState().getColumns(PROJECT_ID)
    expect(layout(boardAfterMove)).toEqual({
      'col-todo': ['a', 'f'],
      'col-doing': ['x', 'b', 'c', 'd', 'e', 'y'],
    })

    const updates = buildColumnRestoreUpdates(placesBefore, boardAfterMove, moves)

    expect(updates.map((u) => u.ticketId)).toEqual(['b', 'c', 'd', 'e'])
    expect(layout(applyOnServer(boardAfterMove, updates))).toEqual({
      'col-todo': ['a', 'b', 'c', 'd', 'e', 'f'],
      'col-doing': ['x', 'y'],
    })
  })

  it('redo of a multi-card move produces the board the move produced', async () => {
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: ['e', 'b', 'd', 'c'],
      toColumnId: 'col-doing',
      toIndex: 1,
      tabId,
    })
    const { placesAfter, afterColumns, moves } = lastMoveEntry()

    // After undo the board is back at the original snapshot
    const updates = buildColumnRestoreUpdates(placesAfter, originalColumns, moves)
    const redone = applyOnServer(originalColumns, updates)

    expect(layout(redone)).toEqual(layout(afterColumns))
    // Not only the same order: the same position numbers as the store holds
    expect(changedPositions(redone, afterColumns)).toEqual([])
  })

  it('undo of a reorder within a column puts the card back where it was', async () => {
    await reorderTickets({
      projectId: PROJECT_ID,
      columnId: 'col-todo',
      ticketIds: ['f'],
      targetIndex: 0,
      tabId,
    })
    const { placesBefore, moves } = lastMoveEntry()
    const boardAfterReorder = useBoardStore.getState().getColumns(PROJECT_ID)
    expect(layout(boardAfterReorder)['col-todo']).toEqual(['f', 'a', 'b', 'c', 'd', 'e'])

    const updates = buildColumnRestoreUpdates(placesBefore, boardAfterReorder, moves)

    expect(updates.map((u) => [u.ticketId, u.position])).toEqual([['f', { afterTicketId: 'e' }]])
    expect(layout(applyOnServer(boardAfterReorder, updates))).toEqual(layout(originalColumns))
  })

  it('undo of a multi-card reorder restores cards that were not next to each other', async () => {
    await reorderTickets({
      projectId: PROJECT_ID,
      columnId: 'col-todo',
      ticketIds: ['b', 'e'],
      targetIndex: 0,
      tabId,
    })
    const { placesBefore, moves } = lastMoveEntry()
    const boardAfterReorder = useBoardStore.getState().getColumns(PROJECT_ID)
    expect(layout(boardAfterReorder)['col-todo']).toEqual(['b', 'e', 'a', 'c', 'd', 'f'])

    const updates = buildColumnRestoreUpdates(placesBefore, boardAfterReorder, moves)

    expect(layout(applyOnServer(boardAfterReorder, updates))).toEqual(layout(originalColumns))
  })
})

describe('restoreTicketPlaces', () => {
  const before = [
    column('todo', [
      ['a', 0],
      ['b', 1],
    ]),
    column('doing', [['x', 2]]),
  ]
  const after = [
    column('todo', [['a', 0]]),
    column('doing', [
      ['b', 1],
      ['x', 2],
    ]),
  ]
  const moves = [{ ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' }]

  function show(columns: ColumnWithTickets[]) {
    useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
  }

  function board() {
    return useBoardStore.getState().getColumns(PROJECT_ID)
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isDemoMode).mockReturnValue(false)
    show(after)
  })

  it('puts the moved ticket back in the store and sends one request with its neighbour', async () => {
    const restore = restoreTicketPlaces(PROJECT_ID, before, moves)

    expect(layout(board())).toEqual(layout(before))
    expect(changedPositions(board(), before)).toEqual([])
    expect(layout(restore.boardBefore)).toEqual(layout(after))
    expect(updateTicketAPI).not.toHaveBeenCalled()

    await restore.persist()

    expect(vi.mocked(updateTicketAPI).mock.calls).toEqual([
      [
        PROJECT_ID,
        'b',
        { columnId: 'todo', resolution: null, resolvedAt: null },
        { afterTicketId: 'a' },
        undefined,
      ],
    ])
  })

  it('keeps what happened since: a new ticket stays, a deleted one does not come back', () => {
    // Since the move: n was created (not saved yet), a was deleted, x was renamed
    const pending = 'ticket-1700000000000-new'
    show([
      {
        ...after[0],
        tickets: [
          createMockTicket({ id: pending, columnId: 'todo', order: 3, projectId: PROJECT_ID }),
        ],
      },
      {
        ...after[1],
        tickets: after[1].tickets.map((t) => (t.id === 'x' ? { ...t, title: 'renamed' } : t)),
      },
    ])

    restoreTicketPlaces(PROJECT_ID, before, moves)

    expect(layout(board())).toEqual({ todo: ['b', pending], doing: ['x'] })
    expect(board()[1].tickets[0].title).toBe('renamed')
    // No two tickets on one rank
    const ranks = board().flatMap((col) => col.tickets.map((t) => t.order))
    expect(new Set(ranks).size).toBe(ranks.length)
  })

  it('does nothing for a moved ticket that is gone', async () => {
    show(after.map((col) => ({ ...col, tickets: col.tickets.filter((t) => t.id !== 'b') })))
    const shown = board()

    const restore = restoreTicketPlaces(PROJECT_ID, before, moves)
    await restore.persist()

    expect(board()).toBe(shown)
    expect(updateTicketAPI).not.toHaveBeenCalled()
  })

  it('restores the resolution of a ticket that returns to another column', () => {
    const resolvedAt = new Date('2026-03-01T10:00:00Z')
    const resolvedBefore = before.map((col) => ({
      ...col,
      tickets: col.tickets.map((t) =>
        t.id === 'b' ? { ...t, resolution: 'Duplicate', resolvedAt } : t,
      ),
    }))

    restoreTicketPlaces(PROJECT_ID, resolvedBefore, moves)

    const b = board()[0].tickets.find((t) => t.id === 'b')
    expect(b).toMatchObject({ resolution: 'Duplicate', resolvedAt })
  })

  it('sends the requests one after the other, in order', async () => {
    const multiBefore = [
      column('todo', [
        ['a', 0],
        ['b', 1],
        ['c', 2],
      ]),
      column('doing', []),
    ]
    show([
      column('todo', [['a', 0]]),
      column('doing', [
        ['b', 1],
        ['c', 2],
      ]),
    ])
    const started: string[] = []
    let inFlight = 0
    vi.mocked(updateTicketAPI).mockImplementation(async (_projectId, ticketId) => {
      expect(inFlight).toBe(0)
      inFlight++
      started.push(ticketId)
      await Promise.resolve()
      inFlight--
      return {} as never
    })

    await restoreTicketPlaces(PROJECT_ID, multiBefore, [
      { ticketId: 'c', fromColumnId: 'todo', toColumnId: 'doing' },
      { ticketId: 'b', fromColumnId: 'todo', toColumnId: 'doing' },
    ]).persist()

    expect(started).toEqual(['b', 'c'])
  })

  it('in demo mode stores the positions and the resolution instead', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)

    await restoreTicketPlaces(PROJECT_ID, before, moves).persist()

    expect(updateTicketAPI).not.toHaveBeenCalled()
    expect(vi.mocked(demoStorage.updateTicket).mock.calls).toEqual([
      [PROJECT_ID, 'b', { columnId: 'todo', order: 1 }],
      [PROJECT_ID, 'b', { resolution: null, resolvedAt: null }],
    ])
  })
})
