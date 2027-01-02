/**
 * Default Role Creation
 *
 * Helper function to create the default roles for a new project.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import {
  DEFAULT_ROLES,
  type ParsedRoleSettings,
  parseDefaultRoleSettings,
} from './default-role-settings'

/** The default roles as the administrators configured them (or the presets). */
export async function loadDefaultRoleSettings(
  client: Prisma.TransactionClient = db,
): Promise<ParsedRoleSettings> {
  const settings = await client.systemSettings.findUnique({
    where: { id: 'system-settings' },
    select: { defaultRolePermissions: true },
  })
  return parseDefaultRoleSettings(settings?.defaultRolePermissions)
}

/**
 * Create the default roles of a project: the three built-in ones and those the
 * administrators added. Call it in the transaction that creates the project,
 * so that there is never a project without an Owner role.
 *
 * @returns the id of each role: a built-in one under its built-in name
 *   ("Admin", also when the administrators renamed it)
 */
export async function createDefaultRolesForProject(
  projectId: string,
  client: Prisma.TransactionClient = db,
): Promise<Map<string, string>> {
  const { defaults, customRoles } = await loadDefaultRoleSettings(client)
  const roleMap = new Map<string, string>()

  for (const preset of DEFAULT_ROLES) {
    const role = await client.role.create({
      data: { ...defaults[preset], isDefault: true, projectId },
    })
    roleMap.set(preset, role.id)
  }

  for (const { id: _, ...config } of customRoles) {
    const role = await client.role.create({ data: { ...config, isDefault: false, projectId } })
    if (!roleMap.has(config.name)) roleMap.set(config.name, role.id)
  }

  return roleMap
}
