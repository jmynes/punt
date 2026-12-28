/**
 * Bring every project's ticket counter (Project.nextTicketNumber) up to date:
 * one more than the highest ticket number in the project.
 *
 * Needed once when upgrading a database created before ticket numbers became
 * permanent, where the new column starts at its default of 1 for every
 * project. Idempotent: a counter that is already past the highest number is
 * left alone, and a counter is never lowered.
 *
 * Run with: pnpm db:backfill-ticket-numbers (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { createPrismaClient } from '../src/lib/prisma-client'
import { backfillTicketNumberCounters } from '../src/lib/ticket-number'

const prisma = createPrismaClient()

async function main() {
  const results = await backfillTicketNumberCounters(prisma)

  const changed = results.filter((r) => r.after !== r.before)
  for (const r of changed) {
    console.log(
      `Ticket counter of ${r.key}: ${r.before} -> ${r.after} (highest ticket ${r.key}-${r.highest})`,
    )
  }

  console.log(
    changed.length > 0
      ? `Ticket counters backfilled: ${changed.length} of ${results.length} project(s)`
      : 'Ticket counters already up to date',
  )
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to backfill ticket counters:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
