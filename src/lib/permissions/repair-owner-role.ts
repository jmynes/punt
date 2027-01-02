/**
 * Projects without a role called "Owner".
 *
 * Who owns a project is decided by that name (`OWNER_ROLE`). Earlier versions
 * let the role be renamed, in a project and in the default roles of new
 * projects; a project made that way has nobody who counts as an Owner, and
 * nothing keeps its last one.
 *
 * `repairOwnerRoles()` gives the role its name back. Run by `pnpm db:push`
 * (prisma/repair-owner-roles.ts) and after a database import. Idempotent.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'
import { parsePermissions } from './constants'
import { findRenamedOwnerRole } from './default-role-settings'
import { DEFAULT_ROLE_NAMES } from './presets'

export interface OwnerRoleRepair {
  /** Projects whose Owner role has its name again, and the name it had */
  repaired: Array<{ key: string; previousName: string }>
  /**
   * Keys of projects in which no role can be told to be the Owner role. They
   * are left alone: a system administrator can put them right with "Reset to
   * defaults" in the project's role settings.
   */
  unresolved: string[]
}

export async function repairOwnerRoles(client: Prisma.TransactionClient): Promise<OwnerRoleRepair> {
  const projects = await client.project.findMany({
    where: { roles: { none: { name: DEFAULT_ROLE_NAMES.OWNER } } },
    select: {
      key: true,
      roles: {
        select: { id: true, name: true, isDefault: true, position: true, permissions: true },
      },
    },
    orderBy: { key: 'asc' },
  })

  const result: OwnerRoleRepair = { repaired: [], unresolved: [] }
  for (const { key, roles } of projects) {
    const owner = findRenamedOwnerRole(
      roles.map((role) => ({ ...role, permissions: parsePermissions(role.permissions) })),
    )
    if (!owner) {
      result.unresolved.push(key)
      continue
    }
    await client.role.update({
      where: { id: owner.id },
      data: { name: DEFAULT_ROLE_NAMES.OWNER },
    })
    result.repaired.push({ key, previousName: owner.name })
  }
  return result
}
