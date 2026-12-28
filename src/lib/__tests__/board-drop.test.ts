import { describe, expect, it } from 'vitest'
import { planCardDrop } from '../board-drop'

const columns = [
  { id: 'todo', tickets: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
  { id: 'doing', tickets: [{ id: 'x' }, { id: 'y' }, { id: 'z' }] },
  { id: 'done', tickets: [] },
]

describe('planCardDrop', () => {
  it('one card dropped in another column is a move to that index', () => {
    expect(planCardDrop(columns, ['b'], 'doing', 1)).toEqual({
      kind: 'move',
      toColumnId: 'doing',
      ticketIds: ['b'],
      toIndex: 1,
    })
  })

  it('one card dropped in its own column is a reorder to that index', () => {
    expect(planCardDrop(columns, ['c'], 'todo', 0)).toEqual({
      kind: 'reorder',
      columnId: 'todo',
      ticketIds: ['c'],
      targetIndex: 0,
    })
  })

  it('several cards of one column dropped in it are reordered above the card at the drop', () => {
    // Among the cards not dragged (b): index 0 is above b, which is at 1 in the column
    expect(planCardDrop(columns, ['a', 'c'], 'todo', 0)).toMatchObject({
      kind: 'reorder',
      targetIndex: 1,
    })
    // Past the last card that is not dragged: the bottom
    expect(planCardDrop(columns, ['a', 'c'], 'todo', 1)).toMatchObject({
      kind: 'reorder',
      targetIndex: 3,
    })
  })

  it('a selection from two columns dropped in one of them is a move of all of it', () => {
    // b from "todo", y and z from "doing", dropped above x
    expect(planCardDrop(columns, ['z', 'b', 'y'], 'doing', 0)).toEqual({
      kind: 'move',
      toColumnId: 'doing',
      ticketIds: ['z', 'b', 'y'],
      toIndex: 0,
    })
  })

  it('does not depend on which selected card comes first', () => {
    // The first dragged id is a card of the target column: still a move
    expect(planCardDrop(columns, ['y', 'b'], 'doing', 2)?.kind).toBe('move')
    expect(planCardDrop(columns, ['b', 'y'], 'doing', 2)?.kind).toBe('move')
  })

  it('leaves out dragged cards that are no longer on the board', () => {
    expect(planCardDrop(columns, ['gone', 'b'], 'done', 0)).toEqual({
      kind: 'move',
      toColumnId: 'done',
      ticketIds: ['b'],
      toIndex: 0,
    })
    expect(planCardDrop(columns, ['gone'], 'done', 0)).toBeNull()
  })

  it('is nothing when the column is not on the board', () => {
    expect(planCardDrop(columns, ['b'], 'nowhere', 0)).toBeNull()
  })
})
