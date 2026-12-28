import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import type { ColumnWithTickets } from '@/types'
import {
  columnEdgePlacements,
  columnsOfTickets,
  edgeSections,
  planSectionEdge,
} from '../send-to-edge'

const SPRINT = 'sprint-1'

/** Columns of tickets given as [id, sprintId]; ranks run through the board in the order listed. */
function board(layout: Record<string, Array<[string, string | null]>>): ColumnWithTickets[] {
  let rank = 0
  return Object.entries(layout).map(([id, tickets], order) => ({
    id,
    name: id,
    order,
    projectId: 'p1',
    tickets: tickets.map(([ticketId, sprintId]) =>
      createMockTicket({ id: ticketId, columnId: id, order: rank++, sprintId }),
    ),
  })) as ColumnWithTickets[]
}

const columns = board({
  todo: [
    ['a', null],
    ['b', SPRINT],
    ['c', SPRINT],
    ['d', SPRINT],
  ],
  doing: [
    ['x', SPRINT],
    ['y', SPRINT],
    ['z', null],
  ],
  done: [],
})

describe('columnsOfTickets', () => {
  it('names the columns that hold the tickets, in board order', () => {
    expect(columnsOfTickets(columns, ['y']).map((c) => c.id)).toEqual(['doing'])
    expect(columnsOfTickets(columns, ['y', 'b']).map((c) => c.id)).toEqual(['todo', 'doing'])
    expect(columnsOfTickets(columns, ['gone'])).toEqual([])
  })
})

describe('columnEdgePlacements (board)', () => {
  it('top: above the first card of the column that is in the same sprint', () => {
    expect(columnEdgePlacements(columns, ['d'], 'top')).toEqual([
      { ticketIds: ['d'], beforeTicketId: 'b' },
    ])
  })

  it('bottom: below the last card of the column that is in the same sprint', () => {
    expect(columnEdgePlacements(columns, ['x'], 'bottom')).toEqual([
      { ticketIds: ['x'], afterTicketId: 'y' },
    ])
  })

  it('one placement per column for a selection that spans columns', () => {
    expect(columnEdgePlacements(columns, ['y', 'd', 'c'], 'top')).toEqual([
      { ticketIds: ['c', 'd'], beforeTicketId: 'b' },
      { ticketIds: ['y'], beforeTicketId: 'x' },
    ])
  })

  it('nothing for a card that is at the edge already, or alone in its list', () => {
    expect(columnEdgePlacements(columns, ['b'], 'top')).toEqual([])
    expect(columnEdgePlacements(columns, ['y'], 'bottom')).toEqual([])
    // z is the only backlog card of its column
    expect(columnEdgePlacements(columns, ['z'], 'top')).toEqual([])
  })
})

describe('planSectionEdge (sprint and backlog tables)', () => {
  it('a reorder within the section: ranked against the rows of the section', () => {
    expect(planSectionEdge(columns, ['y'], SPRINT, 'top')).toEqual({
      joining: [],
      placement: { ticketIds: ['y'], beforeTicketId: 'b' },
    })
    expect(planSectionEdge(columns, ['a'], null, 'bottom')).toEqual({
      joining: [],
      placement: { ticketIds: ['a'], afterTicketId: 'z' },
    })
  })

  it('nothing to place when the rows are at that edge of the section already', () => {
    expect(planSectionEdge(columns, ['b'], SPRINT, 'top').placement).toBeNull()
    expect(planSectionEdge(columns, ['z'], null, 'bottom').placement).toBeNull()
  })

  it('rows of another section join, and all selected rows land together by rank', () => {
    const plan = planSectionEdge(columns, ['z', 'c', 'a'], SPRINT, 'top')

    expect(plan.joining.map((t) => t.id)).toEqual(['a', 'z'])
    expect(plan.placement).toEqual({ ticketIds: ['a', 'c', 'z'], beforeTicketId: 'b' })
  })

  it('joining rows go below the last row of the section for "bottom"', () => {
    const plan = planSectionEdge(columns, ['b'], null, 'bottom')

    expect(plan.joining.map((t) => t.id)).toEqual(['b'])
    expect(plan.placement).toEqual({ ticketIds: ['b'], afterTicketId: 'z' })
  })

  it('rows joining an empty section change section only', () => {
    const plan = planSectionEdge(columns, ['a', 'z'], 'sprint-2', 'top')

    expect(plan.joining.map((t) => t.id)).toEqual(['a', 'z'])
    expect(plan.placement).toBeNull()
  })
})

describe('edgeSections', () => {
  const sprints = [
    { id: 'old', name: 'Sprint 1', status: 'completed' as const },
    { id: 'next', name: 'Sprint 3', status: 'planning' as const },
    { id: 'now', name: 'Sprint 2', status: 'active' as const },
  ]
  const names = (selected: Array<{ sprintId: string | null }>, list = sprints) =>
    edgeSections(list, selected).map((section) => section.name)

  it('offers the active sprint and the backlog', () => {
    expect(names([{ sprintId: null }])).toEqual(['Sprint 2', 'Backlog'])
    expect(names([{ sprintId: 'now' }])).toEqual(['Sprint 2', 'Backlog'])
  })

  it('offers the sprint a selected row is in, after the active one', () => {
    expect(names([{ sprintId: 'next' }, { sprintId: null }])).toEqual([
      'Sprint 2',
      'Sprint 3',
      'Backlog',
    ])
  })

  it('offers the backlog alone when there is no sprint to offer', () => {
    expect(names([{ sprintId: null }], [])).toEqual(['Backlog'])
    expect(edgeSections([], [{ sprintId: null }])).toEqual([
      { sprintId: null, name: 'Backlog', status: null },
    ])
  })
})

/**
 * The context menu is too large to render here; this keeps its Move entries
 * on the functions tested above (and in undo-parity.db.test.ts).
 */
describe('context menu wiring', () => {
  const menu = readFileSync('src/components/board/ticket-context-menu.tsx', 'utf8')

  it('on the board Top and Bottom act on the column the heading names', () => {
    expect(menu).toContain("onClick={() => doSendToColumnEdge('top')}")
    expect(menu).toContain("onClick={() => doSendToColumnEdge('bottom')}")
    expect(menu).toContain('columnsOfTickets(columns, selectedIds)')
  })

  it('in the tables each heading comes with the action for that section', () => {
    expect(menu).toContain('moveSections.map((section, index) => (')
    expect(menu).toContain("onClick={() => doSendToSectionEdge(section, 'top')}")
    expect(menu).toContain("onClick={() => doSendToSectionEdge(section, 'bottom')}")
    expect(menu).toContain('{section.name}')
  })

  it('no entry acts on a list other than the one its heading names', () => {
    expect(menu).not.toMatch(/doSendToPosition|doSendToListPosition|getTicketsInList/)
  })
})
