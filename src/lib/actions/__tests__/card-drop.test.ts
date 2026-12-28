/**
 * The board's drop handler (PUNT-466 #7): `kanban-board.tsx` hands a drop to
 * `dropCards`, which plans it with `planCardDrop` and carries it out with the
 * matching action. The board is too large to render here; the last block
 * keeps its handler on `dropCards`.
 */

import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../ticket-actions', () => ({
  moveTickets: vi.fn().mockResolvedValue(undefined),
  reorderTickets: vi.fn().mockResolvedValue(undefined),
}))

import { dropCards } from '../card-drop'
import { moveTickets, reorderTickets } from '../ticket-actions'

const columns = [
  { id: 'todo', tickets: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
  { id: 'doing', tickets: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] },
  { id: 'done', tickets: [] },
]

const drop = (
  draggedIds: string[],
  targetColumnId: string,
  indexAmongOthers: number,
  sorted: string[] = [],
) =>
  dropCards({
    projectId: 'p1',
    columns,
    draggedIds,
    targetColumnId,
    indexAmongOthers,
    isSorted: (columnId) => sorted.includes(columnId),
    tabId: 'tab-1',
  })

describe('dropCards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('a card dropped in another column is moved there, to the drop index', () => {
    const outcome = drop(['b'], 'doing', 1)

    expect(moveTickets).toHaveBeenCalledWith({
      projectId: 'p1',
      ticketIds: ['b'],
      toColumnId: 'doing',
      toIndex: 1,
      tabId: 'tab-1',
    })
    expect(reorderTickets).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ kind: 'done', drop: { kind: 'move' } })
  })

  it('a card dropped in its own column is reordered', () => {
    const outcome = drop(['c'], 'todo', 0)

    expect(reorderTickets).toHaveBeenCalledWith({
      projectId: 'p1',
      columnId: 'todo',
      ticketIds: ['c'],
      targetIndex: 0,
      tabId: 'tab-1',
    })
    expect(moveTickets).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ kind: 'done', drop: { kind: 'reorder' } })
  })

  it('a selection across columns is one move of all of it, the cards of the target included', () => {
    // b (To Do) and z (In Progress) dropped in In Progress above y
    drop(['z', 'b'], 'doing', 1)

    expect(moveTickets).toHaveBeenCalledTimes(1)
    expect(moveTickets).toHaveBeenCalledWith(
      expect.objectContaining({ ticketIds: ['z', 'b'], toColumnId: 'doing', toIndex: 1 }),
    )
    expect(reorderTickets).not.toHaveBeenCalled()
  })

  it('several cards of one column are reordered above the card at the drop', () => {
    // Among the cards not dragged (b): index 1 is below b, the bottom of the column
    drop(['a', 'c'], 'todo', 1)

    expect(reorderTickets).toHaveBeenCalledWith(
      expect.objectContaining({ columnId: 'todo', ticketIds: ['a', 'c'], targetIndex: 3 }),
    )
  })

  it('a reorder in a sorted column is blocked: nothing is sent', () => {
    expect(drop(['c'], 'todo', 0, ['todo'])).toEqual({ kind: 'blocked', columnId: 'todo' })

    expect(reorderTickets).not.toHaveBeenCalled()
    expect(moveTickets).not.toHaveBeenCalled()
  })

  it('a move into a sorted column is carried out: only reorders need the manual order', () => {
    expect(drop(['b'], 'doing', 0, ['doing']).kind).toBe('done')

    expect(moveTickets).toHaveBeenCalledTimes(1)
  })

  it('nothing to do when the column or the cards are gone', () => {
    expect(drop(['b'], 'archived', 0)).toEqual({ kind: 'none' })
    expect(drop(['gone'], 'todo', 0)).toEqual({ kind: 'none' })

    expect(moveTickets).not.toHaveBeenCalled()
    expect(reorderTickets).not.toHaveBeenCalled()
  })
})

describe('kanban-board.tsx', () => {
  const board = readFileSync('src/components/board/kanban-board.tsx', 'utf8')

  it('hands a drop to dropCards: the board as it was when the drag started, and the drop index', () => {
    expect(board.match(/dropCards\(/g)?.length).toBe(1)
    expect(board).toMatch(
      /dropCards\(\{\s*projectId,\s*columns: snapshot,\s*draggedIds,\s*targetColumnId: dropPosition\.columnId,\s*indexAmongOthers: dropPosition\.rawIndex,/,
    )
    expect(board).toMatch(/isSorted: \(columnId\) => getColumnSort\(columnId\) !== 'manual'/)
  })

  it('holds no drop rule of its own', () => {
    expect(board).not.toMatch(/planCardDrop\(|moveTicketsAction|reorderTicketsAction/)
    expect(board).not.toMatch(/from '@\/lib\/actions'/)
  })

  it('tells the user why a reorder in a sorted column did nothing', () => {
    expect(board).toMatch(
      /outcome\.kind === 'blocked'\) \{\s*showToast\.info\('Clear column sort to reorder manually'/,
    )
  })
})
