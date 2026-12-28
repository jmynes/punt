/**
 * Give every sprint that has no number its permanent per-project number, and
 * bring each project's sprint counter up to date.
 *
 * Needed once when upgrading a database created before sprint numbering.
 * Idempotent: sprints that already have a number are left alone.
 *
 * Run with: pnpm db:backfill-sprint-numbers (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { createPrismaClient } from '../src/lib/prisma-client'
import { backfillSprintNumbers } from '../src/lib/sprint-number'

const prisma = createPrismaClient()

async function main() {
  const projects = await prisma.project.findMany({ select: { id: true, key: true } })

  let total = 0
  for (const project of projects) {
    const count = await prisma.$transaction((tx) => backfillSprintNumbers(tx, project.id))
    if (count > 0) console.log(`Numbered ${count} sprint(s) in ${project.key}`)
    total += count
  }

  console.log(
    total > 0 ? `Sprint numbers backfilled: ${total}` : 'Sprint numbers already up to date',
  )
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to backfill sprint numbers:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
