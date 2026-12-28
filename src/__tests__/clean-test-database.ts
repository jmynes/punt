/**
 * Run by the global test setup (src/__tests__/global-setup.ts) before the
 * first test: removes the users, projects and rate limit counters an earlier,
 * interrupted run left in the test database. See utils/leftover-test-data.ts.
 *
 * DATABASE_URL comes from the environment the setup passes on (.env.test).
 */

import { createPrismaClient } from '../lib/prisma-client'
import { removeLeftoverTestData } from './utils/leftover-test-data'

async function main() {
  const client = createPrismaClient()
  try {
    const removed = await removeLeftoverTestData(client, process.env.DATABASE_URL)
    if (removed.users + removed.projects + removed.rateLimits > 0) {
      console.log(
        `   Removed leftovers of an earlier run: ${removed.users} user(s), ` +
          `${removed.projects} project(s), ${removed.rateLimits} rate limit counter(s)`,
      )
    }
  } finally {
    await client.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
