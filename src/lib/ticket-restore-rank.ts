/**
 * Where a restored ticket sits among the tickets that stayed.
 *
 * A deleted ticket leaves its rank (`Ticket.order`, see `ticket-order.ts`)
 * free, and a restore puts it back on that rank: nothing else has to move.
 * But tickets placed in the meantime renumber the project, and the old rank
 * then means another place. So a deleted ticket also remembers the ticket it
 * sat directly below, and goes back below that one. Only when that ticket is
 * gone too does it go by its old rank, above whatever holds it now.
 *
 * Pure, shared by the server (`ticket-snapshot.ts`) and demo mode.
 */

import {
  compareTicketRank,
  type RankedTicket,
  sortByRank,
  type TicketPlacement,
} from '@/lib/ticket-order'

/** A ticket that came back, with the rank it had when it was deleted. */
export interface RestoredRankedTicket extends RankedTicket {
  /**
   * The ticket that was directly above it in the project when it was deleted:
   * null when it was the first, undefined when that is not known
   */
  rankAboveId?: string | null
}

/**
 * The ticket directly above `ticket` in its project, as `rankAboveId` wants
 * it. `others` are the other tickets of the project.
 */
export function rankAboveOf(ticket: RankedTicket, others: readonly RankedTicket[]): string | null {
  let above: RankedTicket | null = null
  for (const other of others) {
    if (other.id === ticket.id || compareTicketRank(other, ticket) >= 0) continue
    if (above === null || compareTicketRank(other, above) > 0) above = other
  }
  return above?.id ?? null
}

/**
 * The placements that put restored tickets where they belong and give every
 * ticket its own rank. Empty when the tickets are in the right place as they
 * came back: the usual case, and then no ticket is touched.
 *
 * @param existing the other tickets of the project
 * @param restored the tickets that came back, with the ranks they had
 */
export function restoredRankPlacements(
  existing: readonly RankedTicket[],
  restored: readonly RestoredRankedTicket[],
): TicketPlacement[] {
  const restoredIds = new Set(restored.map((ticket) => ticket.id))
  const rankOf = new Map(existing.map((ticket) => [ticket.id, ticket.order]))

  // Where every ticket should be. From the top down, so that a ticket deleted
  // together with the one above it finds that one in place.
  const wanted = sortByRank(existing).map((ticket) => ticket.id)
  for (const ticket of sortByRank(restored)) {
    let index: number
    const above = ticket.rankAboveId == null ? -1 : wanted.indexOf(ticket.rankAboveId)
    if (above !== -1) {
      index = above + 1
    } else if (ticket.rankAboveId === null) {
      index = 0
    } else {
      // Above whatever holds its rank now, or below everything
      index = wanted.findIndex((id) => (rankOf.get(id) ?? -1) >= ticket.order)
      if (index === -1) index = wanted.length
    }
    // Below the restored tickets that are there already: they ranked higher
    while (index < wanted.length && restoredIds.has(wanted[index])) index++
    wanted.splice(index, 0, ticket.id)
  }

  // Nothing to do when that is the order they are in, with a rank of their own
  const all = [...existing, ...restored]
  const current = sortByRank(all).map((ticket) => ticket.id)
  const ranksInUse = new Map<number, number>()
  for (const ticket of all) ranksInUse.set(ticket.order, (ranksInUse.get(ticket.order) ?? 0) + 1)
  const shared = restored.some((ticket) => (ranksInUse.get(ticket.order) ?? 0) > 1)
  if (!shared && current.every((id, index) => id === wanted[index])) return []

  // Name each restored ticket's place by its neighbour, from the bottom up, so
  // that the neighbour is where it will stay
  const placements: TicketPlacement[] = []
  for (let index = wanted.length - 1; index >= 0; index--) {
    const id = wanted[index]
    if (!restoredIds.has(id)) continue
    const below = wanted[index + 1]
    const above = wanted[index - 1]
    if (below !== undefined) placements.push({ ticketIds: [id], beforeTicketId: below })
    else if (above !== undefined) placements.push({ ticketIds: [id], afterTicketId: above })
  }
  return placements
}
