/**
 * Tickets whose creation is in flight.
 *
 * A pasted ticket is shown at once under a placeholder id, and the server is
 * asked to create it. Until it answers, the placeholder is all the client has:
 * the server knows no ticket by that id, so nothing can be done to it there.
 * Undoing the paste (or deleting the ticket) in that moment used to skip the
 * placeholder, and the ticket was created anyway and stayed.
 *
 * Whoever starts a create registers it here; whoever is about to act on a
 * ticket on the server first waits for its create to settle and continues
 * with the saved ticket (`settlePendingCreates`).
 */

import type { TicketWithRelations } from '@/types'

/** Placeholder id -> the saved ticket, or null when the create failed. */
const pending = new Map<string, Promise<TicketWithRelations | null>>()

/**
 * Register creates that are in flight.
 *
 * @param tempIds the placeholder ids the tickets are shown under
 * @param saved   settles when the request is over and the board shows its
 *                outcome: resolves to the saved tickets by placeholder id
 *                (empty when nothing was saved). Must not reject.
 */
export function trackPendingCreates(
  tempIds: string[],
  saved: Promise<Map<string, TicketWithRelations>>,
): void {
  for (const tempId of tempIds) {
    const outcome = saved.then(
      (tickets) => tickets.get(tempId) ?? null,
      () => null,
    )
    pending.set(tempId, outcome)
    outcome.finally(() => {
      if (pending.get(tempId) === outcome) pending.delete(tempId)
    })
  }
}

/** Whether the ticket shown under this id is still being created. */
export function hasPendingCreate(id: string): boolean {
  return pending.has(id)
}

/**
 * Wait for the creates of the given tickets that are still in flight.
 *
 * @returns what became of each ticket that was being created, by the id it
 *          was shown under: the saved ticket, or null when it was not saved.
 *          Ids that were not being created are not in the map.
 */
export async function settlePendingCreates(
  ids: string[],
): Promise<Map<string, TicketWithRelations | null>> {
  const waiting = ids.flatMap((id) => {
    const outcome = pending.get(id)
    return outcome ? [outcome.then((ticket) => [id, ticket] as const)] : []
  })
  return new Map(await Promise.all(waiting))
}

/**
 * Tickets as they are once their creates have settled: a ticket that was
 * being created is replaced by the saved one, or dropped when it was not
 * saved. Tickets that were not being created pass through unchanged.
 */
export async function withSavedTickets<T extends { ticket: TicketWithRelations }>(
  items: T[],
): Promise<T[]> {
  const settled = await settlePendingCreates(items.map(({ ticket }) => ticket.id))
  if (settled.size === 0) return items
  return items.flatMap((item) => {
    if (!settled.has(item.ticket.id)) return [item]
    const saved = settled.get(item.ticket.id)
    return saved ? [{ ...item, ticket: saved }] : []
  })
}
