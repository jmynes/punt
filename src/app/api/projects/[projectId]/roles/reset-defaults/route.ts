import { NextResponse } from 'next/server'
import type { Prisma } from '@/generated/prisma/client'
import { handleApiError } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS, parsePermissions } from '@/lib/permissions'
import { getRoleManager } from '@/lib/permissions/check'
import { loadDefaultRoleSettings } from '@/lib/permissions/create-default-roles'
import {
  DEFAULT_ROLES,
  freeRoleName,
  matchDefaultRoles,
  type RoleConfig,
} from '@/lib/permissions/default-role-settings'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { canManageRolePosition, TOP_ROLE_POSITION } from '@/lib/permissions/role-rank'

/**
 * Give a project the default roles: names, permissions, colours and order.
 *
 * A role is recognised by what it is, not by where it stands
 * (`matchDefaultRoles`), so the members of each role keep the role they have,
 * whatever order the roles were put in. A built-in role that is missing is
 * created. Custom roles that are not among the defaults are deleted, except
 * those with members, which are kept below the default roles (under another
 * name if theirs is taken).
 */
async function applyDefaultRoles(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
  const { defaults, customRoles } = await loadDefaultRoleSettings(tx)
  const roles = (
    await tx.role.findMany({
      where: { projectId },
      select: {
        id: true,
        name: true,
        isDefault: true,
        position: true,
        permissions: true,
        _count: { select: { members: true } },
      },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    })
  ).map((role) => ({ ...role, permissions: parsePermissions(role.permissions) }))

  const builtIn = matchDefaultRoles(roles, defaults)
  const used = new Set([...builtIn.values()].map((role) => role.id))
  const targets: Array<{ roleId?: string; isDefault: boolean; config: RoleConfig }> = []
  for (const preset of DEFAULT_ROLES) {
    targets.push({
      roleId: builtIn.get(preset)?.id,
      isDefault: true,
      config: defaults[preset],
    })
  }
  for (const { id: _, ...config } of customRoles) {
    const role = roles.find((r) => !r.isDefault && r.name === config.name && !used.has(r.id))
    if (role) used.add(role.id)
    targets.push({ roleId: role?.id, isDefault: false, config })
  }

  const others = roles.filter((role) => !used.has(role.id))
  const dropped = others.filter((role) => !role.isDefault && role._count.members === 0)
  const kept = others.filter((role) => !dropped.includes(role))
  await tx.role.deleteMany({ where: { id: { in: dropped.map((role) => role.id) } } })

  // Names are unique at every moment, also between two statements: a role that
  // gets another name lets go of its own first (Admin and Member can swap)
  const names = new Map(roles.map((role) => [role.id, role.name]))
  const taken = new Set(targets.map(({ config }) => config.name))
  const keptNames = new Map<string, string>()
  for (const role of kept) {
    const name = freeRoleName(role.name, taken)
    taken.add(name)
    keptNames.set(role.id, name)
  }
  const renamed = [
    ...targets.flatMap(({ roleId, config }) =>
      roleId && names.get(roleId) !== config.name ? [roleId] : [],
    ),
    ...kept.filter((role) => keptNames.get(role.id) !== role.name).map((role) => role.id),
  ]
  for (const id of renamed) {
    await tx.role.update({ where: { id }, data: { name: `role-${id}` } })
  }

  for (const { roleId, isDefault, config } of targets) {
    const data = { ...config, isDefault }
    if (roleId) await tx.role.update({ where: { id: roleId }, data })
    else await tx.role.create({ data: { ...data, projectId } })
  }
  for (const [index, role] of kept.entries()) {
    await tx.role.update({
      where: { id: role.id },
      data: { name: keptNames.get(role.id), position: targets.length + index },
    })
  }
}

/**
 * GET /api/projects/[projectId]/roles/reset-defaults
 * Returns the system admin default role configuration without applying it.
 * Used by the client to compare current roles against defaults.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    const { defaults, customRoles } = await loadDefaultRoleSettings()

    return NextResponse.json({ defaults, customRoles })
  } catch (error) {
    return handleApiError(error, 'fetch role defaults')
  }
}

/**
 * POST /api/projects/[projectId]/roles/reset-defaults
 * Reset project roles to match system admin defaults.
 * Updates the 3 built-in default roles and syncs custom default roles.
 * Requires members.admin permission.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    const refused = await changeUnderProjectLock(projectId, async (tx) => {
      await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN, tx)

      // The reset rewrites every role, the top one included: only someone who
      // may edit the top role (an Owner, a system admin) may run it
      const manager = await getRoleManager(user.id, projectId, tx)
      if (!canManageRolePosition(manager, TOP_ROLE_POSITION)) {
        return NextResponse.json(
          { error: 'Only an Owner can reset the roles of a project' },
          { status: 403 },
        )
      }

      await applyDefaultRoles(tx, projectId)
      return null
    })
    if (refused) return refused

    // Fetch all roles to return
    const roles = await db.role.findMany({
      where: { projectId },
      select: {
        id: true,
        name: true,
        color: true,
        description: true,
        permissions: true,
        isDefault: true,
        position: true,
        createdAt: true,
        updatedAt: true,
        _count: { select: { members: true } },
      },
      orderBy: { position: 'asc' },
    })

    const rolesWithPermissions = roles.map((role) => ({
      id: role.id,
      name: role.name,
      color: role.color,
      description: role.description,
      permissions: parsePermissions(role.permissions),
      isDefault: role.isDefault,
      position: role.position,
      memberCount: role._count.members,
      createdAt: role.createdAt,
      updatedAt: role.updatedAt,
    }))

    // Emit SSE event
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitRoleEvent({
      type: 'role.updated',
      projectId,
      roleId: 'all',
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(rolesWithPermissions)
  } catch (error) {
    return handleApiError(error, 'reset roles to defaults')
  }
}
