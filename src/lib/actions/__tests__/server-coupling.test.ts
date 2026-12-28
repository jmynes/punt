import { beforeEach, describe, expect, it } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { useBoardStore } from '@/stores/board-store'
import type { ColumnWithTickets } from '@/types'
import { applyServerCoupling, shownCoupling } from '../server-coupling'

const P = 'p1'
const T1 = new Date('2026-01-05T10:00:00.000Z')

function seed(columnOfB = 'todo', fields: Partial<ReturnType<typeof createMockTicket>> = {}) {
  const ticket = (id: string, columnId: string, order: number) =>
    createMockTicket({ id, columnId, order, projectId: P, resolution: null, resolvedAt: null })
  const all = [
    ticket('a', 'todo', 0),
    { ...ticket('b', columnOfB, 1), ...fields },
    ticket('x', 'doing', 2),
    ticket('z', 'done', 3),
  ]
  const columns: ColumnWithTickets[] = ['todo', 'doing', 'done'].map((id, order) => ({
    id,
    name: id === 'todo' ? 'To Do' : id === 'doing' ? 'In Progress' : 'Done',
    order,
    projectId: P,
    tickets: all.filter((t) => t.columnId === id),
  })) as ColumnWithTickets[]
  useBoardStore.setState({ projects: { [P]: columns }, _hasHydrated: true })
}

const shown = () => shownCoupling(P, 'b')
const order = () =>
  Object.fromEntries(
    useBoardStore
      .getState()
      .getColumns(P)
      .map((column) => [column.id, column.tickets.map((t) => t.id)]),
  )

describe('shownCoupling', () => {
  beforeEach(() => seed())

  it('is the column and the resolution the board shows', () => {
    expect(shown()).toEqual({ columnId: 'todo', resolution: null, resolvedAt: null })
  })

  it('is null for a ticket that is not on the board', () => {
    expect(shownCoupling(P, 'gone')).toBeNull()
  })
})

describe('applyServerCoupling', () => {
  beforeEach(() => seed())

  it('does nothing when the server agrees with the board', () => {
    const before = useBoardStore.getState().getColumns(P)

    applyServerCoupling(
      P,
      { id: 'b', columnId: 'todo', order: 1, resolution: null, resolvedAt: null },
      shown(),
    )

    expect(useBoardStore.getState().getColumns(P)).toBe(before)
  })

  it('takes over the column the server holds the ticket in, at its rank', () => {
    // Somebody else moved b to In Progress, above x
    applyServerCoupling(P, { id: 'b', columnId: 'doing', order: 1 }, shown())

    expect(order()).toEqual({ todo: ['a'], doing: ['b', 'x'], done: ['z'] })
  })

  it('takes over the resolution and the date the server kept (a JSON string)', () => {
    seed('done', { resolution: 'Duplicate', resolvedAt: new Date() })

    applyServerCoupling(
      P,
      {
        id: 'b',
        columnId: 'done',
        resolution: 'Duplicate',
        resolvedAt: T1.toISOString() as unknown as Date,
      },
      shown(),
    )

    const b = useBoardStore
      .getState()
      .getColumns(P)[2]
      .tickets.find((t) => t.id === 'b')
    expect(b?.resolvedAt).toEqual(T1)
    expect(b?.resolvedAt).toBeInstanceOf(Date)
  })

  it('reopens on the board a ticket the server did not resolve', () => {
    seed('done', { resolution: 'Done', resolvedAt: T1 })

    applyServerCoupling(
      P,
      { id: 'b', columnId: 'todo', order: 1, resolution: null, resolvedAt: null },
      shown(),
    )

    expect(shown()).toEqual({ columnId: 'todo', resolution: null, resolvedAt: null })
  })

  it('leaves alone what was changed again here while the request was on its way', () => {
    // The edit left b in To Do, unresolved
    const expected = shown()
    // Before the answer arrives the user drags b to Done
    useBoardStore.getState().updateTicket(P, 'b', {
      columnId: 'done',
      resolution: 'Done',
      resolvedAt: T1,
    })

    // The answer to the edit is older than the drag: it still says To Do
    applyServerCoupling(
      P,
      { id: 'b', columnId: 'todo', order: 1, resolution: null, resolvedAt: null },
      expected,
    )

    expect(shown()).toEqual({ columnId: 'done', resolution: 'Done', resolvedAt: T1 })
  })

  it('ignores an answer without a ticket, a ticket that left the board, and an edit that was not shown', () => {
    const before = useBoardStore.getState().getColumns(P)

    applyServerCoupling(P, null, shown())
    applyServerCoupling(P, { id: 'gone', columnId: 'doing' }, shown())
    applyServerCoupling(P, { id: 'b', columnId: 'doing' }, null)
    // An answer that names no column or resolution (a temp ticket's echo)
    applyServerCoupling(P, { id: 'b' }, shown())

    expect(useBoardStore.getState().getColumns(P)).toBe(before)
  })
})
