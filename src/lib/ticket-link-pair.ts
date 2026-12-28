/**
 * One link per pair of tickets and type, whichever ticket it is stored from.
 *
 * A link and its inverse ("A blocks B", "B is blocked by A") are the same link
 * stored as different rows, so the unique key on (from, to, type) cannot stop
 * two requests from storing one each, and it does not see a link that is
 * changed into the inverse of another. Routes that create a link or change
 * its type check for the equivalent link themselves, under a lock on the pair.
 */

import type { Prisma } from '@/generated/prisma/client'
import { INVERSE_LINK_TYPES, type LinkType } from '@/types'

/**
 * Take the transaction-scoped advisory lock on a pair of tickets (the same
 * lock in whichever order the tickets are given). Held until the transaction
 * ends, so a check and the write that follows it are one step for every
 * request about this pair.
 */
export async function lockTicketPair(
  tx: Prisma.TransactionClient,
  ticketId: string,
  otherTicketId: string,
): Promise<void> {
  const [firstId, secondId] = [ticketId, otherTicketId].sort()
  const pairKey = `ticket-link:${firstId}:${secondId}`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${pairKey}, 0))`
}

/** Matches the link `from -[linkType]-> to` in either of the two ways it can be stored. */
export function equivalentLinkWhere(
  fromTicketId: string,
  toTicketId: string,
  linkType: LinkType,
): Prisma.TicketLinkWhereInput {
  return {
    OR: [
      { fromTicketId, toTicketId, linkType },
      // The inverse link (e.g., if A blocks B, B is_blocked_by A)
      {
        fromTicketId: toTicketId,
        toTicketId: fromTicketId,
        linkType: INVERSE_LINK_TYPES[linkType],
      },
    ],
  }
}
