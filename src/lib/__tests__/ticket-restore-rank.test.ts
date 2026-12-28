import { describe, expect, it } from 'vitest'
import { applyPlacements, type RankedTicket } from '@/lib/ticket-order'
import {
  type RestoredRankedTicket,
  rankAboveOf,
  restoredRankPlacements,
} from '@/lib/ticket-restore-rank'

const ticket = (id: string, order: number, extra: Partial<RankedTicket> = {}): RankedTicket => ({
  id,
  columnId: 'col',
  order,
  ...extra,
})

/** A ticket that was deleted at this rank, directly below `rankAboveId`. */
const gone = (id: string, order: number, rankAboveId?: string | null): RestoredRankedTicket => ({
  ...ticket(id, order),
  rankAboveId,
})

/** The ids in rank order once the placements are applied, as the server and the demo do. */
function restoredOrder(existing: RankedTicket[], restored: RestoredRankedTicket[]): string[] {
  const placements = restoredRankPlacements(existing, restored)
  const placed = applyPlacements([...existing, ...restored], placements)
  expect(placed.map((t) => t.order)).toEqual(placed.map((_, index) => index))
  return placed.map((t) => t.id)
}

describe('rankAboveOf', () => {
  it('is the ticket directly above, in any column', () => {
    const tickets = [ticket('a', 0), ticket('b', 4, { columnId: 'other' }), ticket('c', 9)]

    expect(rankAboveOf(tickets[2], tickets)).toBe('b')
    expect(rankAboveOf(tickets[1], tickets)).toBe('a')
  })

  it('is null for the first ticket', () => {
    const tickets = [ticket('a', 0), ticket('b', 1)]

    expect(rankAboveOf(tickets[0], tickets)).toBeNull()
  })
})

describe('restoredRankPlacements', () => {
  it('moves nothing when the ticket is back where it was', () => {
    const existing = [ticket('a', 0), ticket('b', 1), ticket('d', 3)]

    expect(restoredRankPlacements(existing, [gone('c', 2, 'b')])).toEqual([])
  })

  it('moves nothing for several tickets that are back where they were', () => {
    const existing = [ticket('a', 0), ticket('d', 3), ticket('e', 4)]

    // b and c were neighbours; c was deleted first, then b
    expect(restoredRankPlacements(existing, [gone('c', 2, 'b'), gone('b', 1, 'a')])).toEqual([])
    // b was deleted first, so c remembers a
    expect(restoredRankPlacements(existing, [gone('b', 1, 'a'), gone('c', 2, 'a')])).toEqual([])
  })

  it('moves nothing in a project with no other ticket', () => {
    expect(restoredRankPlacements([], [gone('a', 3, null), gone('b', 7, 'a')])).toEqual([])
  })

  it('puts the ticket back below the ticket it was below when its rank was taken', () => {
    // a b [c] d e: c was deleted, then a move renumbered the others
    const existing = [ticket('a', 0), ticket('b', 1), ticket('d', 2), ticket('e', 3)]

    expect(restoredOrder(existing, [gone('c', 2, 'b')])).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('follows its neighbour, not its old rank, when tickets were moved above it', () => {
    // a b [c] d: c was deleted, then d was sent to the top
    const existing = [ticket('d', 0), ticket('a', 1), ticket('b', 2)]

    expect(restoredOrder(existing, [gone('c', 2, 'b')])).toEqual(['d', 'a', 'b', 'c'])
  })

  it('finds its place again when the ranks had gaps and were renumbered', () => {
    // a(0) b(4) [c(7)] d(9), renumbered to a b d: rank 7 is free but means nothing
    const existing = [ticket('a', 0), ticket('b', 1), ticket('d', 2)]

    expect(restoredOrder(existing, [gone('c', 7, 'b')])).toEqual(['a', 'b', 'c', 'd'])
  })

  it('puts a ticket that was first back at the top', () => {
    const existing = [ticket('b', 0), ticket('c', 1)]

    expect(restoredOrder(existing, [gone('a', 0, null)])).toEqual(['a', 'b', 'c'])
  })

  it('puts several tickets back between the tickets they were between', () => {
    // a [b] c [d] e f
    const existing = [ticket('a', 0), ticket('c', 1), ticket('e', 2), ticket('f', 3)]
    const restored = [gone('d', 3, 'c'), gone('b', 1, 'a')]

    expect(restoredOrder(existing, restored)).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })

  it.each([
    ['the upper one deleted first', [gone('b', 1, 'a'), gone('c', 2, 'a')]],
    ['the lower one deleted first', [gone('c', 2, 'b'), gone('b', 1, 'a')]],
    ['given in the other order', [gone('c', 2, 'a'), gone('b', 1, 'a')]],
  ])('puts neighbours deleted together back in their order, %s', (_name, restored) => {
    // a [b c] d, renumbered to a d
    const existing = [ticket('a', 0), ticket('d', 1)]

    expect(restoredOrder(existing, restored)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('goes by its old rank when the ticket it was below is gone too', () => {
    // a b [c] d e: b was deleted for good, the others were renumbered
    const existing = [ticket('a', 0), ticket('d', 1), ticket('e', 2)]

    // Above the ticket that holds rank 2 now
    expect(restoredOrder(existing, [gone('c', 2, 'b')])).toEqual(['a', 'd', 'c', 'e'])
    // Below everything when no ticket ranks that high
    expect(restoredOrder(existing, [gone('c', 9, 'b')])).toEqual(['a', 'd', 'e', 'c'])
  })

  it('goes by its old rank when its neighbour is not known', () => {
    const existing = [ticket('a', 0), ticket('b', 1), ticket('d', 2)]

    expect(restoredOrder(existing, [gone('c', 2)])).toEqual(['a', 'b', 'c', 'd'])
  })

  it('never leaves the restored ticket on a rank another ticket holds', () => {
    // In the right place by its neighbour, but d took rank 2
    const existing = [ticket('a', 0), ticket('b', 1), ticket('d', 2, { number: 1 })]
    const restored = [{ ...gone('c', 2, 'b'), number: 2 }]

    expect(restoredRankPlacements(existing, restored)).not.toEqual([])
    expect(restoredOrder(existing, restored)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('keeps the relative order of the tickets that stayed, in every column', () => {
    const existing = [
      ticket('a', 0, { columnId: 'todo' }),
      ticket('b', 1, { columnId: 'done' }),
      ticket('c', 2, { columnId: 'todo' }),
    ]
    const restored = [{ ...gone('x', 1, 'a'), columnId: 'todo' }]

    const placements = restoredRankPlacements(existing, restored)
    const placed = applyPlacements([...existing, ...restored], placements)

    expect(placed.map((t) => `${t.id}:${t.columnId}`)).toEqual([
      'a:todo',
      'x:todo',
      'b:done',
      'c:todo',
    ])
  })

  it('names only restored tickets, each once', () => {
    const existing = [ticket('a', 0), ticket('c', 1), ticket('e', 2)]
    const restored = [gone('b', 1, 'a'), gone('d', 3, 'c')]

    const placements = restoredRankPlacements(existing, restored)

    expect(placements.flatMap((p) => p.ticketIds).sort()).toEqual(['b', 'd'])
  })
})
