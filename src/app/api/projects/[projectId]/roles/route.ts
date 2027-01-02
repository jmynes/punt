import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, uniqueConflictToNull, validationError } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { isValidPermission, PERMISSIONS, parsePermissions } from '@/lib/permissions'
import { getRoleManager, isMember } from '@/lib/permissions/check'
import { isOwnerRoleName, OWNER_NAME_RESERVED } from '@/lib/permissions/default-role-settings'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { ungrantablePermissions } from '@/lib/permissions/role-rank'

// Schema for creating a new role
const createRoleSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(50, 'Name too long'),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid color format'),
  description: z.string().max(200, 'Description too long').optional(),
  permissions: z.array(z.string()).default([]),
  position: z.number().int().min(0).optional(),
})

/**
 * GET /api/projects/[projectId]/roles - List all roles for a project
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check membership (any member can view roles)
    const membershipExists = await isMember(user.id, projectId)
    if (!membershipExists) {
      return NextResponse.json({ error: 'Not a project member' }, { status: 403 })
    }

    // Get all roles with member counts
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

    // Parse permissions JSON and format response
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

    return NextResponse.json(rolesWithPermissions)
  } catch (error) {
    return handleApiError(error, 'fetch roles')
  }
}

/**
 * POST /api/projects/[projectId]/roles - Create a new custom role
 * Requires members.admin permission
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Require permission to create roles
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN)

    const body = await request.json()
    const parsed = createRoleSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { name, color, description, permissions } = parsed.data

    // Validate permissions
    const validPermissions = permissions.filter(isValidPermission)
    if (validPermissions.length !== permissions.length) {
      return NextResponse.json({ error: 'Invalid permissions provided' }, { status: 400 })
    }

    // Owners are the members of the role with that name: there is one
    if (isOwnerRoleName(name)) {
      return NextResponse.json({ error: OWNER_NAME_RESERVED }, { status: 400 })
    }

    // Decided and written under the project's lock: what the maker may do is
    // what it is at that moment, not what it was when the request arrived
    const role = await uniqueConflictToNull(
      changeUnderProjectLock(projectId, async (tx) => {
        await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_ADMIN, tx)

        // Check if role name already exists in this project
        const existingRole = await tx.role.findFirst({
          where: { projectId, name },
          select: { id: true },
        })
        if (existingRole) {
          return NextResponse.json(
            { error: 'A role with this name already exists' },
            { status: 400 },
          )
        }

        // A role is made only of permissions its maker holds (role-rank.ts)
        const manager = await getRoleManager(user.id, projectId, tx)
        const ungrantable = ungrantablePermissions(manager, [], validPermissions)
        if (ungrantable.length > 0) {
          return NextResponse.json(
            {
              error: 'You can only grant permissions that you hold yourself',
              permissions: ungrantable,
            },
            { status: 403 },
          )
        }

        // Get the highest position to place new role at the end: below every
        // other role, its maker's included
        const maxPositionRole = await tx.role.findFirst({
          where: { projectId },
          orderBy: { position: 'desc' },
          select: { position: true },
        })
        const position = (maxPositionRole?.position ?? 0) + 1

        return tx.role.create({
          data: {
            name,
            color,
            description,
            permissions: validPermissions,
            isDefault: false, // Custom roles are never default
            position,
            projectId,
          },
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
          },
        })
      }),
    )

    if (!role) {
      // Another writer took the name between the check above and this insert
      return NextResponse.json({ error: 'A role with this name already exists' }, { status: 400 })
    }
    if (role instanceof NextResponse) return role

    // Emit SSE event for real-time updates
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitRoleEvent({
      type: 'role.created',
      projectId,
      roleId: role.id,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(
      {
        id: role.id,
        name: role.name,
        color: role.color,
        description: role.description,
        permissions: parsePermissions(role.permissions),
        isDefault: role.isDefault,
        position: role.position,
        memberCount: 0,
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      },
      { status: 201 },
    )
  } catch (error) {
    return handleApiError(error, 'create role')
  }
}
