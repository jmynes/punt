import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BACKLOG_SECTION, dropIndexOver, planSectionDrop, sectionKey } from '../section-drop'

const section = (id: string, ...ids: string[]) => ({
  id,
  tickets: ids.map((ticketId) => ({ id: ticketId })),
})

describe('sectionKey', () => {
  it('is the sprint id, and "backlog" for no sprint', () => {
    expect(sectionKey('sprint-1')).toBe('sprint-1')
    expect(sectionKey(null)).toBe(BACKLOG_SECTION)
    expect(sectionKey(undefined)).toBe(BACKLOG_SECTION)
  })
})

describe('dropIndexOver', () => {
  const shown = section('backlog', 'a', 'c', 'e')

  it('over a row: the index of that row among the rows the section shows', () => {
    expect(dropIndexOver(shown, 'a')).toBe(0)
    expect(dropIndexOver(shown, 'e')).toBe(2)
  })

  it('over the section itself, or a row it does not show: the bottom', () => {
    expect(dropIndexOver(shown, null)).toBe(3)
    // b is in the section but filtered out: no index of the whole section leaks in
    expect(dropIndexOver(shown, 'b')).toBe(3)
    expect(dropIndexOver(undefined, 'a')).toBe(0)
  })
})

describe('planSectionDrop', () => {
  const sprint = section('sprint-1', 'x', 'y', 'z')
  const backlog = section('backlog', 'a', 'b', 'c', 'd', 'e')
  const table = [sprint, backlog]

  it('a row dragged up lands above the row at the drop index', () => {
    expect(planSectionDrop(table, ['d'], 'backlog', 1)).toEqual({
      ticketIds: ['d'],
      joiningIds: [],
      position: { beforeTicketId: 'b' },
    })
  })

  it('a row dragged down: the drop index counts the dragged row above it', () => {
    // Dropped between d and e: index 4 in the list that still holds b
    expect(planSectionDrop(table, ['b'], 'backlog', 4)).toEqual({
      ticketIds: ['b'],
      joiningIds: [],
      position: { beforeTicketId: 'e' },
    })
  })

  it('without a drop index the rows go to the bottom', () => {
    expect(planSectionDrop(table, ['a'], 'backlog', undefined)).toEqual({
      ticketIds: ['a'],
      joiningIds: [],
      position: { afterTicketId: 'e' },
    })
  })

  it('a drop index past the end is the bottom', () => {
    expect(planSectionDrop(table, ['x'], 'backlog', 99)?.position).toEqual({ afterTicketId: 'e' })
  })

  it('several rows of the section land together, in the order the table shows them', () => {
    // Selected bottom-up
    expect(planSectionDrop(table, ['d', 'b'], 'backlog', 0)).toEqual({
      ticketIds: ['b', 'd'],
      joiningIds: [],
      position: { beforeTicketId: 'a' },
    })
  })

  it('rows of another section join at the drop position', () => {
    expect(planSectionDrop(table, ['y', 'x'], 'backlog', 2)).toEqual({
      ticketIds: ['x', 'y'],
      joiningIds: ['x', 'y'],
      position: { beforeTicketId: 'c' },
    })
  })

  it('a selection across sections lands together: the rows of the target move too', () => {
    // x (sprint), b and d (backlog) dropped above c: all three land there, in
    // the order the page shows them (sprint first)
    expect(planSectionDrop(table, ['d', 'x', 'b'], 'backlog', 2)).toEqual({
      ticketIds: ['x', 'b', 'd'],
      joiningIds: ['x'],
      position: { beforeTicketId: 'c' },
    })
  })

  it('a selection across sections dropped at the bottom ranks below the last row that stays', () => {
    expect(planSectionDrop(table, ['e', 'z'], 'backlog', undefined)).toEqual({
      ticketIds: ['z', 'e'],
      joiningIds: ['z'],
      position: { afterTicketId: 'd' },
    })
  })

  it('names a row the section SHOWS: hidden rows are not in the list at all', () => {
    // The backlog holds a b c d e; a filter shows a, c and e
    const filtered = [sprint, section('backlog', 'a', 'c', 'e')]
    // e dropped on c: directly above c (so below the hidden b)
    expect(planSectionDrop(filtered, ['e'], 'backlog', 1)?.position).toEqual({
      beforeTicketId: 'c',
    })
    // a dropped below the last row shown: directly below e
    expect(planSectionDrop(filtered, ['a'], 'backlog', 3)?.position).toEqual({
      afterTicketId: 'e',
    })
  })

  it('rows joining an empty section have no row to rank against', () => {
    expect(planSectionDrop([section('sprint-1'), backlog], ['a'], 'sprint-1', 0)).toEqual({
      ticketIds: ['a'],
      joiningIds: ['a'],
      position: {},
    })
  })

  it('a row let go where it is changes nothing', () => {
    // On itself, and directly below itself
    expect(planSectionDrop(table, ['b'], 'backlog', 1)).toBeNull()
    expect(planSectionDrop(table, ['b'], 'backlog', 2)).toBeNull()
    // A block of neighbours dropped on one of its own rows
    expect(planSectionDrop(table, ['b', 'c'], 'backlog', 2)).toBeNull()
    // Rows that are not neighbours do move together
    expect(planSectionDrop(table, ['b', 'd'], 'backlog', 1)).toEqual({
      ticketIds: ['b', 'd'],
      joiningIds: [],
      position: { beforeTicketId: 'c' },
    })
  })

  it('nothing to do for a section or rows the table does not show', () => {
    expect(planSectionDrop(table, ['a'], 'sprint-9', 0)).toBeNull()
    expect(planSectionDrop(table, ['gone'], 'backlog', 0)).toBeNull()
  })
})

/**
 * The backlog page and the sprint view are too large to render here; this
 * keeps their drop handlers on the shared action, with the rows they SHOW.
 */
describe.each([
  ['src/app/(app)/projects/[projectId]/backlog/page.tsx'],
  ['src/components/sprints/sprint-backlog-view.tsx'],
])('%s', (path) => {
  const source = readFileSync(path, 'utf8')

  it('drops rows through dropTicketsInSection, given the sections as shown', () => {
    expect(source.match(/dropTicketsInSection\(/g)?.length).toBe(1)
    expect(source).toMatch(/dropTicketsInSection\(\{\s*projectId,\s*sections: shownSections,/)
    expect(source).not.toMatch(/planSectionDrop\(|rankTickets\(|applyBacklogOrder|existingOrder/)
  })

  it('reads the drop index among the rows shown, for the indicator and the drop alike', () => {
    expect(source).toMatch(/dropIndexOver\(\s*shownSections\.find\(/)
    // Nothing the pointer collision made up, and no index of the whole section
    expect(source).not.toMatch(/data\.current\?\.insertIndex/)
  })

  it('a section sorted by a column header takes no drop position', () => {
    expect(source).toMatch(/positioned: !sorted,/)
  })

  it('sends no sprint change of its own', () => {
    expect(source).not.toMatch(/useUpdateTicketSprint|updateTicketSprintMutation|pushSprintMove/)
  })
})

describe('backlog page', () => {
  const page = readFileSync('src/app/(app)/projects/[projectId]/backlog/page.tsx', 'utf8')

  it('lists the backlog by rank before the view sort is applied', () => {
    expect(page).toMatch(/const rankedBacklog = ticketsBySprint\.backlog \?\? \[\]/)
  })

  it('plans a drop in the backlog among its filtered rows', () => {
    expect(page).toMatch(/\{ id: BACKLOG_SECTION, tickets: filteredBacklogTickets \}/)
  })
})
