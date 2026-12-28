/**
 * Create PostgreSQL indexes that Prisma schema cannot express.
 *
 * Prisma does not support expression/functional indexes, so these must
 * be applied separately after `prisma db push`.
 *
 * Run with: pnpm db:indexes (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { createPrismaClient } from '../src/lib/prisma-client'

const prisma = createPrismaClient()

async function main() {
  // Case-insensitive username lookups use `mode: 'insensitive'` which
  // translates to `WHERE lower(username) = lower($1)`. The B-tree unique
  // index on `username` cannot be used for this — PostgreSQL needs a
  // functional index on the lowercased value.
  await prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "User_username_lower_idx" ON "User" (lower(username))`,
  )
  console.log('Created index: User_username_lower_idx')

  // Sprint numbers are unique per project. Declared here as a partial index
  // (numbered sprints only) rather than @@unique in the schema: Prisma treats
  // adding a unique constraint to an existing table as potential data loss and
  // would require --accept-data-loss on every upgrade.
  await prisma.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "Sprint_projectId_number_key" ON "Sprint" ("projectId", "number") WHERE "number" IS NOT NULL`,
  )
  console.log('Created index: Sprint_projectId_number_key')
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to create indexes:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
