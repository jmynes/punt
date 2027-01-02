import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, validationError } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS, parsePermissions } from '@/lib/permissions'
import { getRoleManager } from '@/lib/permissions/check'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { canReorderRoles } from '@/lib/permissions/role-rank'

// Schema for reordering roles
const reorderRolesSchema = z.object({
  roleIds: z.array(z.string()).min(1, 'At least one role ID is required'),
})

/**
 * POST /api/projects/[projectId]/roles/reorder - Reorder roles
 * Requires members.admin permission
 * Accepts an array of role IDs in the desired order
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Require permission to manage roles
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    const body = await request.json()
    const parsed = reorderRolesSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { roleIds } = parsed.data

    // Checked and written under the project's lock
    const refused = await changeUnderProjectLock(projectId, async (tx) => {
      await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN, tx)

      // The list is the new order of ALL the project's roles, each once. A
      // shorter list would number its roles from the top and leave the others
      // where they are, on the same positions.
      const existingRoles = await tx.role.findMany({
        where: { projectId },
        select: { id: true, position: true },
      })
      const known = new Set(existingRoles.map((role) => role.id))
      if (
        roleIds.length !== existingRoles.length ||
        new Set(roleIds).size !== roleIds.length ||
        !roleIds.every((id) => known.has(id))
      ) {
        return NextResponse.json(
          { error: 'The list must name every role of this project exactly once' },
          { status: 400 },
        )
      }

      // Only roles below the holder's own rank change place, and only among
      // the places below it (role-rank.ts)
      const manager = await getRoleManager(user.id, projectId, tx)
      if (!canReorderRoles(manager, existingRoles, roleIds)) {
        return NextResponse.json(
          { error: 'Cannot move roles equal to or higher than your own, or above your own' },
          { status: 403 },
        )
      }

      for (const [index, roleId] of roleIds.entries()) {
        await tx.role.update({ where: { id: roleId }, data: { position: index } })
      }
      return null
    })
    if (refused) return refused

    // Return updated roles list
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
        _count: {
          select: { members: true },
        },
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

    // Emit SSE event for real-time updates
    // Use empty roleId since this is a bulk reorder operation
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitRoleEvent({
      type: 'role.reordered',
      projectId,
      roleId: '',
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(rolesWithPermissions)
  } catch (error) {
    return handleApiError(error, 'reorder roles')
  }
}
