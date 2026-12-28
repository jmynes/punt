import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { planSectionDrop } from '../section-drop'

const rows = (...ids: string[]) => ids.map((id) => ({ id }))

describe('planSectionDrop', () => {
  const section = rows('a', 'b', 'c', 'd', 'e')

  it('a row dragged up lands above the row at the drop index', () => {
    expect(planSectionDrop(section, rows('d'), new Set(['d']), 1)).toEqual({
      ticketIds: ['d'],
      position: { beforeTicketId: 'b' },
    })
  })

  it('a row dragged down: the drop index counts the dragged row above it', () => {
    // Dropped between d and e: index 4 in the list that still holds b
    expect(planSectionDrop(section, rows('b'), new Set(['b']), 4)).toEqual({
      ticketIds: ['b'],
      position: { beforeTicketId: 'e' },
    })
  })

  it('without a drop index the rows go to the bottom', () => {
    expect(planSectionDrop(section, rows('a'), new Set(['a']), undefined)).toEqual({
      ticketIds: ['a'],
      position: { afterTicketId: 'e' },
    })
  })

  it('several rows land together, in the order given', () => {
    expect(planSectionDrop(section, rows('b', 'd'), new Set(['b', 'd']), 0)).toEqual({
      ticketIds: ['b', 'd'],
      position: { beforeTicketId: 'a' },
    })
  })

  it('rows joining from another section are placed among the rows of this one', () => {
    expect(planSectionDrop(section, rows('x', 'y'), new Set(['x', 'y']), 2)).toEqual({
      ticketIds: ['x', 'y'],
      position: { beforeTicketId: 'c' },
    })
    expect(planSectionDrop([], rows('x'), new Set(['x']), 0)).toEqual({
      ticketIds: ['x'],
      position: {},
    })
  })

  it('a drop index past the end is the bottom', () => {
    expect(planSectionDrop(section, rows('x'), new Set(['x']), 99).position).toEqual({
      afterTicketId: 'e',
    })
  })
})

/**
 * The backlog page is too large to render here; this keeps its drop handler
 * on the shared helper, for the backlog like for a sprint.
 */
describe('backlog page', () => {
  const page = readFileSync('src/app/(app)/projects/[projectId]/backlog/page.tsx', 'utf8')

  it('places dropped rows with planSectionDrop, in the section as ranked', () => {
    expect(page.match(/planSectionDrop\(/g)?.length).toBe(2)
    expect(page).not.toMatch(/applyBacklogOrder|existingOrder/)
  })

  it('lists the backlog by rank before the view sort is applied', () => {
    expect(page).toMatch(/const rankedBacklog = ticketsBySprint\.backlog \?\? \[\]/)
  })
})
