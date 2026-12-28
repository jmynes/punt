import { describe, expect, it } from 'vitest'
import {
  applyPlacement,
  applyPlacements,
  columnIndexOfDrop,
  compareTicketRank,
  edgePlacement,
  neighbourInList,
  placementAtIndex,
  type RankedTicket,
  sortByRank,
  TicketPlacementError,
} from '../ticket-order'

/** Tickets from `column: names`, ranked 0..n-1 in the order they are listed. */
function board(layout: Record<string, string[]>): RankedTicket[] {
  let order = 0
  return Object.entries(layout).flatMap(([columnId, names]) =>
    names.map((id) => ({ id, columnId, order: order++, number: order })),
  )
}

/** Each column's ticket ids, top to bottom. */
function columnsOf(placed: Array<{ id: string; columnId: string; order: number }>) {
  const columns: Record<string, string[]> = {}
  for (const ticket of [...placed].sort((a, b) => a.order - b.order)) {
    columns[ticket.columnId] ??= []
    columns[ticket.columnId].push(ticket.id)
  }
  return columns
}

function expectRanks(placed: Array<{ order: number }>) {
  expect(placed.map((t) => t.order)).toEqual(placed.map((_, index) => index))
}

describe('compareTicketRank', () => {
  it('orders by rank first', () => {
    const tickets = [
      { id: 'b', columnId: 'c', order: 2 },
      { id: 'a', columnId: 'c', order: 1 },
    ]
    expect(sortByRank(tickets).map((t) => t.id)).toEqual(['a', 'b'])
  })

  it('breaks a tie by the older update, then by the lower number', () => {
    const tickets: RankedTicket[] = [
      { id: 'newer', columnId: 'c', order: 4, updatedAt: '2026-02-01T00:00:00Z', number: 1 },
      {
        id: 'high',
        columnId: 'c',
        order: 4,
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        number: 9,
      },
      {
        id: 'low',
        columnId: 'c',
        order: 4,
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        number: 3,
      },
    ]
    expect(sortByRank(tickets).map((t) => t.id)).toEqual(['low', 'high', 'newer'])
  })

  it('keeps the given order of tickets it cannot tell apart', () => {
    const tickets = ['x', 'y', 'z'].map((id) => ({ id, columnId: 'c', order: 0 }))
    expect(sortByRank(tickets).map((t) => t.id)).toEqual(['x', 'y', 'z'])
    expect(compareTicketRank(tickets[0], tickets[1])).toBe(0)
  })

  it('treats a missing or unreadable date as the oldest', () => {
    const tickets: RankedTicket[] = [
      { id: 'dated', columnId: 'c', order: 0, updatedAt: '2026-01-01T00:00:00Z' },
      { id: 'garbage', columnId: 'c', order: 0, updatedAt: 'not a date' },
      { id: 'none', columnId: 'c', order: 0, updatedAt: null },
    ]
    expect(sortByRank(tickets).map((t) => t.id)).toEqual(['garbage', 'none', 'dated'])
  })
})

describe('applyPlacements', () => {
  const start = () => board({ todo: ['a', 'b', 'c', 'd'], doing: ['x', 'y', 'z'], done: [] })

  it('with no placements renumbers 0..n-1 and keeps the order shown', () => {
    const placed = applyPlacements([
      { id: 'c', columnId: 'todo', order: 7, number: 3 },
      { id: 'a', columnId: 'todo', order: 0, number: 1 },
      { id: 'x', columnId: 'doing', order: 0, number: 4 },
      { id: 'b', columnId: 'todo', order: 0, number: 2 },
    ])

    expect(placed).toEqual([
      { id: 'a', columnId: 'todo', order: 0 },
      { id: 'b', columnId: 'todo', order: 1 },
      { id: 'x', columnId: 'doing', order: 2 },
      { id: 'c', columnId: 'todo', order: 3 },
    ])
  })

  it('places one ticket above a neighbour in another column', () => {
    const placed = applyPlacement(start(), {
      ticketIds: ['b'],
      columnId: 'doing',
      beforeTicketId: 'y',
    })

    expect(columnsOf(placed)).toEqual({ todo: ['a', 'c', 'd'], doing: ['x', 'b', 'y', 'z'] })
    expectRanks(placed)
  })

  it('places one ticket below a neighbour', () => {
    const placed = applyPlacement(start(), {
      ticketIds: ['a'],
      columnId: 'doing',
      afterTicketId: 'z',
    })

    expect(columnsOf(placed)).toEqual({ todo: ['b', 'c', 'd'], doing: ['x', 'y', 'z', 'a'] })
    expectRanks(placed)
  })

  it('reorders inside a column when no column is given', () => {
    const placed = applyPlacement(start(), { ticketIds: ['d'], beforeTicketId: 'a' })

    expect(columnsOf(placed)).toEqual({ todo: ['d', 'a', 'b', 'c'], doing: ['x', 'y', 'z'] })
    expectRanks(placed)
  })

  it('places several tickets together, in the order given', () => {
    const placed = applyPlacement(start(), {
      ticketIds: ['d', 'a', 'y'],
      columnId: 'doing',
      beforeTicketId: 'z',
    })

    expect(columnsOf(placed)).toEqual({ todo: ['b', 'c'], doing: ['x', 'd', 'a', 'y', 'z'] })
    expectRanks(placed)
  })

  it('counts an index among the other tickets of the target column', () => {
    const at = (index: number) =>
      columnsOf(applyPlacement(start(), { ticketIds: ['b'], columnId: 'doing', index })).doing

    expect(at(0)).toEqual(['b', 'x', 'y', 'z'])
    expect(at(1)).toEqual(['x', 'b', 'y', 'z'])
    expect(at(3)).toEqual(['x', 'y', 'z', 'b'])
    expect(at(99)).toEqual(['x', 'y', 'z', 'b'])
    expect(at(-5)).toEqual(['b', 'x', 'y', 'z'])
  })

  it('uses the column of the first ticket for an index without a column', () => {
    const placed = applyPlacement(start(), { ticketIds: ['c', 'a'], index: 1 })

    expect(columnsOf(placed).todo).toEqual(['b', 'c', 'a', 'd'])
  })

  it('puts tickets at the bottom of a column when only the column is given', () => {
    const placed = applyPlacement(start(), { ticketIds: ['a', 'c'], columnId: 'doing' })

    expect(columnsOf(placed)).toEqual({ todo: ['b', 'd'], doing: ['x', 'y', 'z', 'a', 'c'] })
    expectRanks(placed)
  })

  it('keeps the ranks of tickets moved into an empty column, in the order given', () => {
    const placed = applyPlacement(start(), { ticketIds: ['d', 'b'], columnId: 'done' })

    // b and d held ranks 1 and 3: d takes the first, b the second
    expect(placed.filter((t) => t.columnId === 'done')).toEqual([
      { id: 'd', columnId: 'done', order: 1 },
      { id: 'b', columnId: 'done', order: 3 },
    ])
    expect(columnsOf(placed)).toEqual({
      todo: ['a', 'c'],
      doing: ['x', 'y', 'z'],
      done: ['d', 'b'],
    })
    expectRanks(placed)
  })

  it('places a ticket at a rank of the project', () => {
    const at = (rank: number) =>
      applyPlacement(start(), { ticketIds: ['z'], rank }).map((t) => t.id)

    expect(at(0)).toEqual(['z', 'a', 'b', 'c', 'd', 'x', 'y'])
    expect(at(2)).toEqual(['a', 'b', 'z', 'c', 'd', 'x', 'y'])
    expect(at(6)).toEqual(['a', 'b', 'c', 'd', 'x', 'y', 'z'])
    expect(at(500)).toEqual(['a', 'b', 'c', 'd', 'x', 'y', 'z'])
    expect(at(-1)).toEqual(['z', 'a', 'b', 'c', 'd', 'x', 'y'])
  })

  it('moves nothing when a placement gives neither a position nor a column', () => {
    const placed = applyPlacement(start(), { ticketIds: ['c', 'a'] })

    expect(placed.map((t) => t.id)).toEqual(['a', 'b', 'c', 'd', 'x', 'y', 'z'])
  })

  it('ignores an empty placement and repeated ids', () => {
    expect(applyPlacement(start(), { ticketIds: [], columnId: 'done' })).toEqual(
      applyPlacements(start()),
    )
    const placed = applyPlacement(start(), { ticketIds: ['a', 'a'], columnId: 'done' })
    expect(placed.filter((t) => t.columnId === 'done').map((t) => t.id)).toEqual(['a'])
  })

  it('applies each placement to the result of the one before', () => {
    const placed = applyPlacements(start(), [
      { ticketIds: ['x'], columnId: 'todo', beforeTicketId: 'a' },
      { ticketIds: ['d'], afterTicketId: 'x' },
      { ticketIds: ['b'], columnId: 'done' },
    ])

    expect(columnsOf(placed)).toEqual({
      todo: ['x', 'd', 'a', 'c'],
      doing: ['y', 'z'],
      done: ['b'],
    })
    expectRanks(placed)
  })

  it('repairs ties while it places: tickets that were not tied keep their order', () => {
    const tied: RankedTicket[] = [
      { id: 'a', columnId: 'todo', order: 0, number: 1 },
      { id: 'b', columnId: 'todo', order: 0, number: 2 },
      { id: 'c', columnId: 'todo', order: 5, number: 3 },
      { id: 'x', columnId: 'doing', order: 0, number: 4 },
      { id: 'y', columnId: 'doing', order: 9, number: 5 },
    ]

    const placed = applyPlacement(tied, { ticketIds: ['y'], beforeTicketId: 'x' })

    expect(columnsOf(placed)).toEqual({ todo: ['a', 'b', 'c'], doing: ['y', 'x'] })
    expectRanks(placed)
  })

  it('does not change the tickets it was given', () => {
    const tickets = start()
    const copy = structuredClone(tickets)

    applyPlacement(tickets, { ticketIds: ['a'], columnId: 'doing', index: 0 })

    expect(tickets).toEqual(copy)
  })

  describe('refuses', () => {
    it('a ticket that is not in the project', () => {
      expect(() =>
        applyPlacement(start(), { ticketIds: ['a', 'nope'], columnId: 'doing' }),
      ).toThrow(TicketPlacementError)
    })

    it('a neighbour that is not in the project', () => {
      expect(() => applyPlacement(start(), { ticketIds: ['a'], beforeTicketId: 'nope' })).toThrow(
        'Neighbour ticket not found',
      )
    })

    it('a neighbour that is one of the moved tickets', () => {
      expect(() => applyPlacement(start(), { ticketIds: ['a', 'b'], afterTicketId: 'a' })).toThrow(
        'next to itself',
      )
    })

    it('two ways of saying where', () => {
      expect(() =>
        applyPlacement(start(), { ticketIds: ['a'], beforeTicketId: 'b', index: 0 }),
      ).toThrow('only one of')
    })

    it('with a status of 400 for the API', () => {
      try {
        applyPlacement(start(), { ticketIds: ['nope'] })
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(TicketPlacementError)
        expect((error as TicketPlacementError).status).toBe(400)
      }
    })
  })
})

describe('placementAtIndex', () => {
  const column = ['a', 'b', 'c']

  it('names the card below the drop', () => {
    expect(placementAtIndex(['m'], 'doing', column, 1)).toEqual({
      ticketIds: ['m'],
      columnId: 'doing',
      beforeTicketId: 'b',
    })
  })

  it('names the last card when dropped at the bottom', () => {
    expect(placementAtIndex(['m'], 'doing', column, 3)).toEqual({
      ticketIds: ['m'],
      columnId: 'doing',
      afterTicketId: 'c',
    })
    expect(placementAtIndex(['m'], 'doing', column, 99).afterTicketId).toBe('c')
  })

  it('names no card for an empty column', () => {
    expect(placementAtIndex(['m'], 'doing', [], 0)).toEqual({ ticketIds: ['m'], columnId: 'doing' })
  })

  it('does not count the moved tickets themselves', () => {
    // b is being moved: the index counts a and c only
    expect(placementAtIndex(['b'], undefined, column, 1)).toEqual({
      ticketIds: ['b'],
      beforeTicketId: 'c',
    })
  })

  it('skips cards that cannot be named and takes the nearest one that can', () => {
    const saved = (id: string) => !id.startsWith('temp-')

    expect(placementAtIndex(['m'], 'doing', ['a', 'temp-1', 'c'], 1, saved).beforeTicketId).toBe(
      'c',
    )
    expect(placementAtIndex(['m'], 'doing', ['a', 'temp-1'], 1, saved)).toEqual({
      ticketIds: ['m'],
      columnId: 'doing',
      afterTicketId: 'a',
    })
    expect(placementAtIndex(['m'], 'doing', ['temp-1'], 0, saved)).toEqual({
      ticketIds: ['m'],
      columnId: 'doing',
    })
  })

  it('gives the same result as the index it stands for', () => {
    const tickets = board({ todo: ['m', 'n'], doing: ['a', 'b', 'c'] })
    for (let index = 0; index <= 4; index++) {
      const byIndex = applyPlacement(tickets, { ticketIds: ['n', 'm'], columnId: 'doing', index })
      const byNeighbour = applyPlacement(
        tickets,
        placementAtIndex(['n', 'm'], 'doing', ['a', 'b', 'c'], index),
      )
      expect(byNeighbour).toEqual(byIndex)
    }
  })
})

describe('neighbourInList', () => {
  it('names the first row below the moved block', () => {
    expect(neighbourInList(['a', 'm', 'n', 'b'], new Set(['m', 'n']))).toEqual({
      beforeTicketId: 'b',
    })
  })

  it('names the row above when the block is at the bottom', () => {
    expect(neighbourInList(['a', 'b', 'm'], new Set(['m']))).toEqual({ afterTicketId: 'b' })
  })

  it('is empty when the list holds only the moved rows, or none of them', () => {
    expect(neighbourInList(['m', 'n'], new Set(['m', 'n']))).toEqual({})
    expect(neighbourInList(['a', 'b'], new Set(['m']))).toEqual({})
  })

  it('skips rows that cannot be named', () => {
    const saved = (id: string) => !id.startsWith('temp-')
    expect(neighbourInList(['a', 'm', 'temp-1'], new Set(['m']), saved)).toEqual({
      afterTicketId: 'a',
    })
  })
})

describe('edgePlacement', () => {
  const list = ['a', 'b', 'c', 'd'].map((id) => ({ id }))

  it('to the top: above the first other ticket, in list order', () => {
    expect(edgePlacement(list, new Set(['d', 'b']), 'top')).toEqual({
      ticketIds: ['b', 'd'],
      beforeTicketId: 'a',
    })
  })

  it('to the bottom: below the last other ticket', () => {
    expect(edgePlacement(list, new Set(['a', 'c']), 'bottom')).toEqual({
      ticketIds: ['a', 'c'],
      afterTicketId: 'd',
    })
  })

  it('skips moving tickets when it looks for the neighbour', () => {
    expect(edgePlacement(list, new Set(['a', 'c']), 'top')).toEqual({
      ticketIds: ['a', 'c'],
      beforeTicketId: 'b',
    })
  })

  it('is null when the tickets are at that edge already', () => {
    expect(edgePlacement(list, new Set(['a', 'b']), 'top')).toBeNull()
    expect(edgePlacement(list, new Set(['d']), 'bottom')).toBeNull()
    expect(edgePlacement(list, new Set(['d']), 'top')).not.toBeNull()
  })

  it('is null when there is nothing to stand next to, or nothing to move', () => {
    expect(edgePlacement(list, new Set(['a', 'b', 'c', 'd']), 'top')).toBeNull()
    expect(edgePlacement(list, new Set(), 'bottom')).toBeNull()
    expect(edgePlacement([], new Set(['a']), 'top')).toBeNull()
  })

  it('never needs a position below 0: the top of a list that starts at rank 0', () => {
    const tickets = board({ todo: ['a', 'b', 'c', 'd'] })
    const placement = edgePlacement(tickets, new Set(['c', 'd']), 'top')

    const placed = applyPlacement(tickets, placement as NonNullable<typeof placement>)

    expect(placed.map((t) => t.id)).toEqual(['c', 'd', 'a', 'b'])
    expectRanks(placed)
  })
})

describe('columnIndexOfDrop', () => {
  const column = ['a', 'b', 'c', 'd', 'e']

  it('is the index in the whole column of the card the group lands above', () => {
    // b and d are dragged; the others are a, c, e
    expect(columnIndexOfDrop(column, ['b', 'd'], 0)).toBe(0) // above a
    expect(columnIndexOfDrop(column, ['b', 'd'], 1)).toBe(2) // above c
    expect(columnIndexOfDrop(column, ['b', 'd'], 2)).toBe(4) // above e
  })

  it('is the length of the column for a drop below every card', () => {
    expect(columnIndexOfDrop(column, ['b', 'd'], 3)).toBe(5)
    expect(columnIndexOfDrop(column, ['b', 'd'], 99)).toBe(5)
  })

  it('treats a negative index as the top', () => {
    expect(columnIndexOfDrop(column, ['a', 'b'], -1)).toBe(2)
  })
})
