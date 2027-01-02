import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { handleApiError, rateLimitExceeded, uniqueConflictToNull } from '@/lib/api-utils'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { canAssignRole } from '@/lib/permissions/check'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { consumeRateLimit } from '@/lib/rate-limit'
import { findUserToAdd, memberUserSelect, NO_SUCH_USER } from '@/lib/user-directory'

// Schema for adding a member: the person is named by `identifier` (their exact
// username or exact email address) or by `userId`, never both
const addMemberSchema = z
  .object({
    userId: z.string().min(1).optional(),
    identifier: z.string().trim().min(1).max(254).optional(),
    roleId: z.string().min(1, 'Role ID is required'),
  })
  .refine((data) => (data.userId === undefined) !== (data.identifier === undefined), {
    message: 'Name the user by identifier (username or email address) or by userId',
  })

/**
 * GET /api/projects/[projectId]/members - Get all members of a project
 * Requires project membership. Email addresses are sent to system admins only.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    const members = await db.projectMember.findMany({
      where: { projectId },
      include: {
        user: { select: memberUserSelect(user) },
        role: {
          select: {
            id: true,
            name: true,
            color: true,
            description: true,
            position: true,
            isDefault: true,
          },
        },
      },
      orderBy: [{ role: { position: 'asc' } }, { user: { name: 'asc' } }],
    })

    // Format response to include role details
    const membersWithRoles = members.map((m) => ({
      id: m.id,
      userId: m.userId,
      projectId: m.projectId,
      roleId: m.roleId,
      overrides: m.overrides,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      user: m.user,
      role: m.role,
    }))

    return NextResponse.json(membersWithRoles)
  } catch (error) {
    return handleApiError(error, 'fetch project members')
  }
}

/**
 * The role a new member gets, or the refusal: the caller needs members.manage,
 * and the same rank rule as a role change (PATCH on a member) applies, only a
 * role that ranks below the caller's own unless the caller is a system admin.
 *
 * Asked twice: before anyone is looked up, and again through the transaction
 * that adds the member.
 */
async function assignableRole(
  userId: string,
  projectId: string,
  roleId: string,
  client: Prisma.TransactionClient = db,
) {
  await requirePermission(userId, projectId, PERMISSIONS.MEMBERS_MANAGE, client)
  const role = await client.role.findFirst({
    where: { id: roleId, projectId },
    select: { id: true, name: true },
  })
  if (!role) {
    return NextResponse.json({ error: 'Invalid role for this project' }, { status: 400 })
  }
  if (!(await canAssignRole(userId, projectId, role.id, client))) {
    return NextResponse.json(
      { error: 'Cannot assign roles equal to or higher than your own' },
      { status: 403 },
    )
  }
  return role
}

/**
 * POST /api/projects/[projectId]/members - Add a member to a project
 * Requires members.manage permission, and the role must rank below the
 * caller's own (system admins may assign any role): `canAssignRole`
 *
 * Body: `{ roleId, identifier }` (exact username or exact email address,
 * ignoring case) or `{ roleId, userId }`.
 *
 * For anyone but a system admin this request must not work as a way to find
 * out which accounts exist (see `src/lib/user-directory.ts`): no account, a
 * disabled account, and an email address of someone who is already a member
 * all get the same 404, and those misses are rate limited per person.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check permission to manage members
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_MANAGE)

    const body = await request.json()
    const parsed = addMemberSchema.safeParse(body)

    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid request data', details: parsed.error.flatten() },
        { status: 400 },
      )
    }

    const { userId, identifier, roleId } = parsed.data

    // First: the answer must not depend on whether the named user exists
    const role = await assignableRole(user.id, projectId, roleId)
    if (role instanceof NextResponse) return role

    // A system admin has the whole directory anyway: no limit, plain answers.
    // Anyone else gets a number of misses, taken up front and handed back
    // when the request turns out not to be one.
    const guesses = user.isSystemAdmin
      ? null
      : await consumeRateLimit(user.id, 'projects/members/add', { countOnly: 'failures' })
    if (guesses && !guesses.allowed) {
      return rateLimitExceeded(guesses)
    }

    const target = await findUserToAdd(
      identifier !== undefined ? { identifier } : { userId: userId as string },
      projectId,
    )

    if (user.isSystemAdmin) {
      if (!target) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }
      if (!target.isActive) {
        return NextResponse.json({ error: 'Cannot add disabled user to project' }, { status: 400 })
      }
    } else if (!target?.isActive || (target.isMember && !target.namedByUsername)) {
      // Counted as a miss: the slot taken above is kept
      return NextResponse.json({ error: NO_SUCH_USER }, { status: 404 })
    }

    if (target.isMember) {
      // Named by username or id: someone the caller sees in the member list
      await guesses?.refund()
      return NextResponse.json(
        { error: 'User is already a member of this project' },
        { status: 400 },
      )
    }

    const targetUserId = target.id

    // Create the membership, under the project's lock: the role is still one the
    // caller may give, and is not deleted meanwhile
    const member = await uniqueConflictToNull(
      changeUnderProjectLock(projectId, async (tx) => {
        const current = await assignableRole(user.id, projectId, roleId, tx)
        if (current instanceof NextResponse) return current
        return tx.projectMember.create({
          data: {
            userId: targetUserId,
            projectId,
            roleId,
          },
          include: {
            user: { select: memberUserSelect(user) },
            role: {
              select: {
                id: true,
                name: true,
                color: true,
                description: true,
                position: true,
                isDefault: true,
              },
            },
          },
        })
      }),
    )

    await guesses?.refund()

    if (!member) {
      // A concurrent request added this user between the check above and this insert
      return NextResponse.json(
        { error: 'User is already a member of this project' },
        { status: 400 },
      )
    }
    if (member instanceof NextResponse) return member

    // Emit SSE event for member added
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitMemberEvent({
      type: 'member.added',
      memberId: member.id,
      targetUserId,
      projectId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        roleId: role.id,
        roleName: role.name,
      },
    })

    return NextResponse.json({
      id: member.id,
      userId: member.userId,
      projectId: member.projectId,
      roleId: member.roleId,
      overrides: member.overrides,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      user: member.user,
      role: member.role,
    })
  } catch (error) {
    return handleApiError(error, 'add member')
  }
}
