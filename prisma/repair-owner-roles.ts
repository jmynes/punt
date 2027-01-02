/**
 * Give the Owner role of every project its name back, where an earlier version
 * let it be renamed: who owns a project is decided by that name.
 * Idempotent: projects that have an "Owner" role are left alone.
 *
 * Run with: pnpm db:repair-owner-roles (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { repairOwnerRoles } from '../src/lib/permissions/repair-owner-role'
import { createPrismaClient } from '../src/lib/prisma-client'

const prisma = createPrismaClient()

async function main() {
  const { repaired, unresolved } = await repairOwnerRoles(prisma)
  for (const { key, previousName } of repaired) {
    console.log(`${key}: the role "${previousName}" is called "Owner" again`)
  }
  if (unresolved.length > 0) {
    console.warn(
      `No Owner role found in: ${unresolved.join(', ')}. ` +
        'As a system administrator, use "Reset to defaults" under Project Settings > Roles ' +
        'and give the role to a member.',
    )
  }
  if (repaired.length === 0 && unresolved.length === 0) console.log('Owner roles already in order')
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => {
    console.error('Failed to repair owner roles:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
