/**
 * Create PostgreSQL indexes that Prisma schema cannot express.
 *
 * Prisma does not support expression/functional indexes, so these must
 * be applied separately after `prisma db push`. The indexes themselves are
 * listed in `src/lib/custom-indexes.ts`.
 *
 * A unique index that existing rows make impossible (two usernames that
 * differ only in case) is reported and skipped; the script still succeeds, so
 * the rest of `pnpm db:push` runs.
 *
 * Run with: pnpm db:indexes (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { ensureCustomIndexes } from '../src/lib/custom-indexes'
import { createPrismaClient } from '../src/lib/prisma-client'

const prisma = createPrismaClient()

ensureCustomIndexes(prisma, { info: console.log, warn: console.warn })
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to create indexes:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
