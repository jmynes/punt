import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, notFoundError, uniqueConflictToNull } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { isValidPermission, PERMISSIONS, parsePermissions } from '@/lib/permissions'
import { getRoleManager, isMember } from '@/lib/permissions/check'
import {
  findRenamedOwnerRole,
  isOwnerRoleName,
  OWNER_NAME_RESERVED,
} from '@/lib/permissions/default-role-settings'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { canManageRolePosition, ungrantablePermissions } from '@/lib/permissions/role-rank'
import { OWNER_ROLE } from '@/lib/project-owners'

const ROLE_OUT_OF_REACH = 'Cannot change roles equal to or higher than your own'

// Schema for updating a role
const updateRoleSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(50, 'Name too long').optional(),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid color format')
    .optional(),
  description: z.string().max(200, 'Description too long').nullable().optional(),
  permissions: z.array(z.string()).optional(),
  position: z.number().int().min(0).optional(),
})

/**
 * GET /api/projects/[projectId]/roles/[roleId] - Get a single role
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string; roleId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, roleId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check membership
    const membershipExists = await isMember(user.id, projectId)
    if (!membershipExists) {
      return NextResponse.json({ error: 'Not a project member' }, { status: 403 })
    }

    const role = await db.role.findFirst({
      where: { id: roleId, projectId },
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
    })

    if (!role) {
      return notFoundError('Role')
    }

    return NextResponse.json({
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
    })
  } catch (error) {
    return handleApiError(error, 'fetch role')
  }
}

/**
 * PATCH /api/projects/[projectId]/roles/[roleId] - Update a role
 * Requires members.admin permission
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; roleId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, roleId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Require permission to manage roles
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    const body = await request.json()
    const parsed = updateRoleSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request data', details: parsed.error.flatten() },
        { status: 400 },
      )
    }

    const { name, color, description, permissions, position } = parsed.data

    // Validate permissions if provided
    let validPermissions: string[] | undefined
    if (permissions) {
      validPermissions = permissions.filter(isValidPermission)
      if (validPermissions.length !== permissions.length) {
        return NextResponse.json({ error: 'Invalid permissions provided' }, { status: 400 })
      }
    }

    // Everything below depends on the roles as they are: decided and written
    // under the project's lock
    const role = await uniqueConflictToNull(
      changeUnderProjectLock(projectId, async (tx) => {
        await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN, tx)

        // Get existing role
        const existingRole = await tx.role.findFirst({
          where: { id: roleId, projectId },
        })

        if (!existingRole) {
          return notFoundError('Role')
        }

        // Only a role that ranks below the holder's own; an Owner also the Owner
        // role (role-rank.ts)
        const manager = await getRoleManager(user.id, projectId, tx)
        if (!canManageRolePosition(manager, existingRole.position)) {
          return NextResponse.json({ error: ROLE_OUT_OF_REACH }, { status: 403 })
        }

        // Owners are the members of the role with this name (requireProjectOwner,
        // the last-Owner checks): renamed, the project would have none
        if (name !== undefined && name !== existingRole.name && existingRole.name === OWNER_ROLE) {
          return NextResponse.json({ error: 'The Owner role cannot be renamed' }, { status: 400 })
        }

        // And no other role can take the name. A built-in role that lost it (renamed
        // by an earlier version) can have it back.
        if (name !== undefined && name !== existingRole.name && isOwnerRoleName(name)) {
          const renamedOwner = findRenamedOwnerRole(
            (await tx.role.findMany({ where: { projectId } })).map((role) => ({
              ...role,
              permissions: parsePermissions(role.permissions),
            })),
          )
          if (name !== OWNER_ROLE || renamedOwner?.id !== existingRole.id) {
            return NextResponse.json({ error: OWNER_NAME_RESERVED }, { status: 400 })
          }
        }

        // Check if new name conflicts with existing role
        if (name && name !== existingRole.name) {
          const conflictingRole = await tx.role.findFirst({
            where: { projectId, name },
          })
          if (conflictingRole) {
            return NextResponse.json(
              { error: 'A role with this name already exists' },
              { status: 400 },
            )
          }
        }

        // Only a permission the holder has themselves can be added. What the role
        // already had may stay, and anything may be taken away.
        if (validPermissions) {
          const ungrantable = ungrantablePermissions(
            manager,
            parsePermissions(existingRole.permissions),
            validPermissions,
          )
          if (ungrantable.length > 0) {
            return NextResponse.json(
              {
                error: 'You can only grant permissions that you hold yourself',
                permissions: ungrantable,
              },
              { status: 403 },
            )
          }
        }

        // A role is moved only to a place strictly below the holder's own rank
        if (
          position !== undefined &&
          position !== existingRole.position &&
          !manager.isSystemAdmin &&
          !(manager.rolePosition !== null && manager.rolePosition < position)
        ) {
          return NextResponse.json(
            { error: 'Cannot move a role to your own rank or above it' },
            { status: 403 },
          )
        }

        // Build update data
        const updateData: Record<string, unknown> = {}
        if (name !== undefined) updateData.name = name
        if (color !== undefined) updateData.color = color
        if (description !== undefined) updateData.description = description
        if (validPermissions !== undefined) {
          updateData.permissions = validPermissions
        }
        if (position !== undefined) updateData.position = position

        return tx.role.update({
          where: { id: roleId },
          data: updateData,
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
        })
      }),
    )

    if (!role) {
      // Another writer took the name between the check above and this update
      return NextResponse.json({ error: 'A role with this name already exists' }, { status: 400 })
    }
    if (role instanceof NextResponse) return role

    // Emit SSE event for real-time updates
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitRoleEvent({
      type: 'role.updated',
      projectId,
      roleId: role.id,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({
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
    })
  } catch (error) {
    return handleApiError(error, 'update role')
  }
}

/**
 * DELETE /api/projects/[projectId]/roles/[roleId] - Delete a role
 * Requires members.admin permission
 * Cannot delete default roles or roles with members
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; roleId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, roleId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Require permission to manage roles
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    // Checked and deleted under the project's lock: nobody changes the roles or
    // adds a member meanwhile. (The role has onDelete: Cascade, which would
    // delete its members if it had any.)
    const refused = await changeUnderProjectLock(projectId, async (tx) => {
      await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN, tx)

      // Get the role with member count
      const role = await tx.role.findFirst({
        where: { id: roleId, projectId },
        select: {
          id: true,
          name: true,
          isDefault: true,
          position: true,
          _count: {
            select: { members: true },
          },
        },
      })

      if (!role) {
        return notFoundError('Role')
      }

      // Only a role that ranks below the holder's own (role-rank.ts)
      const manager = await getRoleManager(user.id, projectId, tx)
      if (!canManageRolePosition(manager, role.position)) {
        return NextResponse.json({ error: ROLE_OUT_OF_REACH }, { status: 403 })
      }

      // Cannot delete default roles, nor the role that owns the project
      if (role.isDefault || role.name === OWNER_ROLE) {
        return NextResponse.json({ error: 'Cannot delete default roles' }, { status: 400 })
      }

      // Cannot delete roles that have members
      if (role._count.members > 0) {
        return NextResponse.json(
          {
            error: 'Cannot delete role with members. Reassign members first.',
            memberCount: role._count.members,
          },
          { status: 400 },
        )
      }

      await tx.role.delete({
        where: { id: roleId },
      })

      // Renumber the remaining roles so the deleted role leaves no gap
      // (positions stay 0..n-1, the same numbering drag-reorder writes)
      const remainingRoles = await tx.role.findMany({
        where: { projectId },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, position: true },
      })
      for (const [index, remaining] of remainingRoles.entries()) {
        if (remaining.position !== index) {
          await tx.role.update({
            where: { id: remaining.id },
            data: { position: index },
          })
        }
      }
      return null
    })
    if (refused) return refused

    // Emit SSE event for real-time updates
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitRoleEvent({
      type: 'role.deleted',
      projectId,
      roleId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'delete role')
  }
}
