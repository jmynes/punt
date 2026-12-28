/**
 * Give every ticket its own position: `Ticket.order` becomes the ticket's rank
 * in its project, 0..n-1, with no two tickets on the same one.
 *
 * Needed once when upgrading a database written by versions that let
 * positions tie (several cards of a column with the same `order`, which made
 * their order change on reload). Tickets keep the order they were shown in:
 * by current `order`, tied ones by the older `updatedAt` first, then by the
 * lower number; tickets that were not tied keep their relative order.
 * Idempotent: a project whose ranks are already 0..n-1 is left untouched.
 *
 * Run with: pnpm db:backfill-ticket-order (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { createPrismaClient } from '../src/lib/prisma-client'
import { repairTicketOrders } from '../src/lib/ticket-positions'

const prisma = createPrismaClient()

async function main() {
  const results = await repairTicketOrders(prisma)

  const changed = results.filter((r) => r.renumbered > 0)
  for (const r of changed) {
    console.log(
      `Ticket positions of ${r.key}: ${r.columnTieGroups} tied position(s) in columns ` +
        `(${r.columnTiedTickets} ticket(s)), ${r.rankTieGroups} rank(s) shared across the project; ` +
        `renumbered ${r.renumbered} of ${r.tickets} ticket(s)`,
    )
  }

  console.log(
    changed.length > 0
      ? `Ticket positions repaired: ${changed.length} of ${results.length} project(s)`
      : 'Ticket positions already unique',
  )
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to repair ticket positions:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
