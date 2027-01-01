import { NextResponse } from 'next/server'
import { z } from 'zod'
import { Prisma } from '@/generated/prisma/client'
import { handleApiError, notFoundError } from '@/lib/api-utils'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { isValidPermission, PERMISSIONS, parsePermissions } from '@/lib/permissions'
import { canAssignRole, canManageMember, getRoleManager, isMember } from '@/lib/permissions/check'
import { canManageRolePosition, ungrantablePermissions } from '@/lib/permissions/role-rank'
import { lockProjectMemberships, OWNER_ROLE } from '@/lib/project-owners'
import { lockProject } from '@/lib/ticket-number'
import { memberUserSelect } from '@/lib/user-directory'

// Schema for updating a member
const updateMemberSchema = z.object({
  roleId: z.string().optional(),
  overrides: z.array(z.string()).nullable().optional(),
})

const LAST_OWNER = 'last-owner'

/**
 * Inside a transaction, before a member stops being an Owner (a change of
 * role, or the end of the membership): the project must keep another Owner.
 *
 * Takes the project's lock and the lock on its memberships first, so that two
 * such changes run one after the other and the second sees what the first
 * did: two Owners who demote or remove each other at the same moment cannot
 * leave the project without one, and neither can an Owner who steps down
 * while the other deletes their account (which takes the second lock, see
 * `@/lib/project-owners`).
 *
 * @returns false when the member is the project's only Owner
 */
async function keepsAnOwner(
  tx: Prisma.TransactionClient,
  projectId: string,
  memberId: string,
): Promise<boolean> {
  await lockProject(tx, projectId)
  await lockProjectMemberships(tx, [projectId])
  const member = await tx.projectMember.findFirst({
    where: { id: memberId, projectId },
    select: { role: { select: { name: true } } },
  })
  if (member?.role.name !== OWNER_ROLE) return true
  const others = await tx.projectMember.count({
    where: { projectId, role: { name: OWNER_ROLE }, id: { not: memberId } },
  })
  return others > 0
}

/** True when both lists hold the same permissions, in any order. */
function samePermissions(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a)
  return set.size === new Set(b).size && b.every((permission) => set.has(permission))
}

/**
 * GET /api/projects/[projectId]/members/[memberId] - Get a single member
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string; memberId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, memberId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check membership
    const membershipExists = await isMember(user.id, projectId)
    if (!membershipExists) {
      return NextResponse.json({ error: 'Not a project member' }, { status: 403 })
    }

    const member = await db.projectMember.findFirst({
      where: { id: memberId, projectId },
      include: {
        // Email addresses are sent to system admins only
        user: { select: memberUserSelect(user) },
        role: {
          select: {
            id: true,
            name: true,
            color: true,
            description: true,
            permissions: true,
            position: true,
            isDefault: true,
          },
        },
      },
    })

    if (!member) {
      return notFoundError('Member')
    }

    // Parse role permissions and member overrides
    const rolePermissions = parsePermissions(member.role.permissions)
    const overridePermissions = parsePermissions(member.overrides)

    return NextResponse.json({
      id: member.id,
      userId: member.userId,
      projectId: member.projectId,
      roleId: member.roleId,
      overrides: overridePermissions,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      user: member.user,
      role: {
        ...member.role,
        permissions: rolePermissions,
      },
      effectivePermissions: [...new Set([...rolePermissions, ...overridePermissions])],
    })
  } catch (error) {
    return handleApiError(error, 'fetch member')
  }
}

/**
 * PATCH /api/projects/[projectId]/members/[memberId] - Update a member's role or overrides
 * Requires members.manage permission (for role changes)
 * Requires members.admin permission (for override changes)
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; memberId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, memberId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Only members may look up or change members; the checks below decide what they may change
    await requireMembership(user.id, projectId)

    // Get the target member first
    const targetMember = await db.projectMember.findFirst({
      where: { id: memberId, projectId },
      select: {
        id: true,
        userId: true,
        roleId: true,
        overrides: true,
        role: { select: { name: true, position: true } },
      },
    })

    if (!targetMember) {
      return notFoundError('Member')
    }

    const body = await request.json()
    const parsed = updateMemberSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request data', details: parsed.error.flatten() },
        { status: 400 },
      )
    }

    const { roleId, overrides } = parsed.data

    // Check permissions for role change
    if (roleId !== undefined && roleId !== targetMember.roleId) {
      // Get the target role to check hierarchy
      const newRole = await db.role.findFirst({
        where: { id: roleId, projectId },
        select: { id: true, name: true, position: true },
      })
      if (!newRole) {
        return NextResponse.json({ error: 'Invalid role for this project' }, { status: 400 })
      }

      // Self role change: only allow demotion (unless system admin)
      if (targetMember.userId === user.id) {
        // System admins can self-promote within any project
        if (!user.isSystemAdmin && newRole.position <= targetMember.role.position) {
          return NextResponse.json(
            { error: 'Cannot promote yourself to a higher or equal rank' },
            { status: 400 },
          )
        }
        // Self-demotion is allowed, system admins can self-promote
      } else {
        // Changing someone else's role - need members.manage permission
        await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_MANAGE)

        // Check if user can manage this member (hierarchy check)
        const canManage = await canManageMember(user.id, targetMember.userId, projectId)
        if (!canManage) {
          return NextResponse.json(
            { error: 'Cannot modify members with equal or higher rank' },
            { status: 403 },
          )
        }

        // Check if user can assign the target role
        const canAssign = await canAssignRole(user.id, projectId, roleId)
        if (!canAssign) {
          return NextResponse.json(
            { error: 'Cannot assign roles equal to or higher than your own' },
            { status: 403 },
          )
        }
      }
    }

    // Check permissions for override change
    if (overrides !== undefined) {
      // Need members.admin permission for override changes
      await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

      // Validate overrides are valid permissions
      if (overrides !== null) {
        const invalidPermissions = overrides.filter((p) => !isValidPermission(p))
        if (invalidPermissions.length > 0) {
          return NextResponse.json(
            { error: 'Invalid permissions provided', invalid: invalidPermissions },
            { status: 400 },
          )
        }
      }

      // members.admin is bounded by its holder's rank and own permissions
      // (role-rank.ts). Somebody else's overrides: only a member who ranks
      // below. One's own: allowed, and by the rule below it gains nothing.
      const manager = await getRoleManager(user.id, projectId)
      if (
        targetMember.userId !== user.id &&
        !canManageRolePosition(manager, targetMember.role.position)
      ) {
        return NextResponse.json(
          { error: 'Cannot change the permissions of members with equal or higher rank' },
          { status: 403 },
        )
      }

      // Only a permission the holder has themselves can be given. What the
      // member already had may stay, and anything may be taken away.
      const ungrantable = ungrantablePermissions(
        manager,
        parsePermissions(targetMember.overrides),
        overrides ?? [],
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

    // Build update data
    const updateData: Record<string, unknown> = {}
    if (roleId !== undefined) updateData.roleId = roleId
    if (overrides !== undefined) {
      updateData.overrides = overrides === null ? Prisma.DbNull : overrides
    }

    const memberInclude = {
      user: { select: memberUserSelect(user) },
      role: {
        select: {
          id: true,
          name: true,
          color: true,
          description: true,
          permissions: true,
          position: true,
          isDefault: true,
        },
      },
    } satisfies Prisma.ProjectMemberInclude

    // Update the member. A change of role is checked and written under the
    // project's lock: the project keeps an Owner.
    const changesRole = roleId !== undefined && roleId !== targetMember.roleId
    const member = await db.$transaction(async (tx) => {
      if (changesRole && !(await keepsAnOwner(tx, projectId, memberId))) return LAST_OWNER
      return tx.projectMember.update({
        where: { id: memberId },
        data: updateData,
        include: memberInclude,
      })
    })
    if (member === LAST_OWNER) {
      return NextResponse.json(
        { error: 'Cannot remove the last Owner. Transfer ownership first.' },
        { status: 400 },
      )
    }

    // Parse role permissions and member overrides
    const rolePermissions = parsePermissions(member.role.permissions)
    const overridePermissions = parsePermissions(member.overrides)

    // Emit SSE events for what changed
    const tabId = request.headers.get('X-Tab-Id') || undefined
    if (roleId !== undefined && roleId !== targetMember.roleId) {
      projectEvents.emitMemberEvent({
        type: 'member.role.updated',
        memberId: member.id,
        targetUserId: member.userId,
        projectId,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
        changes: {
          roleId: member.role.id,
          roleName: member.role.name,
          previousRoleId: targetMember.roleId,
          previousRoleName: targetMember.role.name,
        },
      })
    }

    // Overrides grant permissions on top of the role: the member's open tabs
    // have to refetch what they may do
    if (
      overrides !== undefined &&
      !samePermissions(parsePermissions(targetMember.overrides), overridePermissions)
    ) {
      projectEvents.emitMemberEvent({
        type: 'member.overrides.updated',
        memberId: member.id,
        targetUserId: member.userId,
        projectId,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
      })
    }

    return NextResponse.json({
      id: member.id,
      userId: member.userId,
      projectId: member.projectId,
      roleId: member.roleId,
      overrides: overridePermissions,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      user: member.user,
      role: {
        ...member.role,
        permissions: rolePermissions,
      },
      effectivePermissions: [...new Set([...rolePermissions, ...overridePermissions])],
    })
  } catch (error) {
    return handleApiError(error, 'update member')
  }
}

/**
 * DELETE /api/projects/[projectId]/members/[memberId] - Remove a member
 * Requires members.manage permission
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; memberId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, memberId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Only members may remove members (including themselves)
    await requireMembership(user.id, projectId)

    // Get the target member
    const targetMember = await db.projectMember.findFirst({
      where: { id: memberId, projectId },
      select: {
        id: true,
        userId: true,
        role: { select: { id: true, name: true } },
      },
    })

    if (!targetMember) {
      return notFoundError('Member')
    }

    // Leaving the project yourself needs no permission; removing someone else does
    if (targetMember.userId !== user.id) {
      await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_MANAGE)

      // Check hierarchy
      const canManage = await canManageMember(user.id, targetMember.userId, projectId)
      if (!canManage) {
        return NextResponse.json(
          { error: 'Cannot remove members with equal or higher rank' },
          { status: 403 },
        )
      }
    }

    // Remove the member, under the project's lock: the project keeps an Owner
    const removed = await db.$transaction(async (tx) => {
      if (!(await keepsAnOwner(tx, projectId, memberId))) return LAST_OWNER
      const { count } = await tx.projectMember.deleteMany({ where: { id: memberId, projectId } })
      return count
    })
    if (removed === LAST_OWNER) {
      const error =
        targetMember.userId === user.id
          ? 'Cannot leave as the last Owner. Transfer ownership first.'
          : 'Cannot remove the last Owner. Transfer ownership first.'
      return NextResponse.json({ error }, { status: 400 })
    }
    // Somebody else removed the member in the meantime
    if (removed === 0) {
      return notFoundError('Member')
    }

    // Emit SSE event for member removed
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitMemberEvent({
      type: 'member.removed',
      memberId,
      targetUserId: targetMember.userId,
      projectId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        previousRoleId: targetMember.role.id,
        previousRoleName: targetMember.role.name,
      },
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'remove member')
  }
}
