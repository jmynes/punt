import { NextResponse } from 'next/server'
import { z } from 'zod'
import { accountDeletionRefused, deleteUserAccount } from '@/lib/account-deletion'
import { uniqueConflictToNull } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { DEMO_TEAM_MEMBERS, DEMO_USER, isDemoMode } from '@/lib/demo/demo-config'
import { DEMO_PROJECTS, DEMO_ROLES, getDemoMembersForProject } from '@/lib/demo/demo-data'
import { projectEvents } from '@/lib/events'
import { hashPassword, validatePasswordStrength, verifyPassword } from '@/lib/password'
import {
  decryptTotpSecret,
  markRecoveryCodeUsed,
  verifyRecoveryCode,
  verifyTotpToken,
} from '@/lib/totp'

async function verifyReauth(
  userId: string,
  password: string,
  totpCode?: string,
  isRecoveryCode?: boolean,
): Promise<NextResponse | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      totpEnabled: true,
      totpSecret: true,
      totpRecoveryCodes: true,
    },
  })

  if (!user?.passwordHash) {
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  const isValidPassword = await verifyPassword(password, user.passwordHash)
  if (!isValidPassword) {
    return NextResponse.json({ error: 'Invalid password' }, { status: 401 })
  }

  if (user.totpEnabled && user.totpSecret) {
    if (!totpCode) {
      return NextResponse.json({ error: '2FA code required', requires2fa: true }, { status: 401 })
    }

    if (isRecoveryCode) {
      if (!user.totpRecoveryCodes) {
        return NextResponse.json({ error: 'No recovery codes available' }, { status: 401 })
      }

      const codeIndex = await verifyRecoveryCode(totpCode, user.totpRecoveryCodes)
      if (codeIndex === -1) {
        return NextResponse.json({ error: 'Invalid recovery code' }, { status: 401 })
      }

      const updatedCodes = markRecoveryCodeUsed(user.totpRecoveryCodes, codeIndex)
      await db.user.update({
        where: { id: userId },
        data: { totpRecoveryCodes: updatedCodes },
      })
    } else {
      const secret = decryptTotpSecret(user.totpSecret)
      const isValidTotp = verifyTotpToken(totpCode, secret)
      if (!isValidTotp) {
        return NextResponse.json({ error: 'Invalid 2FA code' }, { status: 401 })
      }
    }
  }

  return null
}

/**
 * The project memberships that promoting a user to system admin touched.
 * Returned by the promotion and sent back with `isSystemAdmin: false` to undo it.
 */
const membershipChangesSchema = z.object({
  /** IDs of memberships the promotion created */
  created: z.array(z.string()),
  /** Memberships the promotion raised to Admin, with the role they had before */
  promoted: z.array(z.object({ membershipId: z.string(), previousRoleId: z.string() })),
})

type MembershipChanges = z.infer<typeof membershipChangesSchema>

const updateUserSchema = z
  .object({
    name: z.string().min(1).optional(),
    email: z.string().email().optional(),
    password: z.string().optional(),
    isSystemAdmin: z.boolean().optional(),
    isActive: z.boolean().optional(),
    revertMemberships: membershipChangesSchema.optional(),
    /**
     * With `isSystemAdmin: true`: set the admin flag only and leave the user's
     * project memberships exactly as they are. Sent when a "Remove admin" is
     * undone, which must not re-run the add-to-every-project side effect of a
     * promotion.
     */
    keepMemberships: z.boolean().optional(),
  })
  .refine((data) => data.keepMemberships === undefined || data.isSystemAdmin === true, {
    message: 'keepMemberships is only valid together with isSystemAdmin: true',
    path: ['keepMemberships'],
  })

/**
 * Undo the membership side effects of a promotion to system admin: delete the
 * memberships it created and give back the roles it replaced. Only rows that
 * belong to the user are touched, and a role is only restored within the
 * membership's own project.
 */
async function revertAdminMemberships(userId: string, changes: MembershipChanges) {
  await db.$transaction(async (tx) => {
    if (changes.created.length > 0) {
      await tx.projectMember.deleteMany({
        where: { id: { in: changes.created }, userId },
      })
    }

    for (const { membershipId, previousRoleId } of changes.promoted) {
      const membership = await tx.projectMember.findFirst({
        where: { id: membershipId, userId },
        select: { id: true, projectId: true },
      })
      if (!membership) continue

      const previousRole = await tx.role.findFirst({
        where: { id: previousRoleId, projectId: membership.projectId },
        select: { id: true },
      })
      if (!previousRole) continue

      await tx.projectMember.update({
        where: { id: membership.id },
        data: { roleId: previousRole.id },
      })
    }
  })
}

/**
 * GET /api/admin/users/[username] - Get a specific user by username
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    await requireSystemAdmin()

    const { username } = await params

    // Handle demo mode - return demo user data
    if (isDemoMode()) {
      const allDemoUsers = [DEMO_USER, ...DEMO_TEAM_MEMBERS]
      const demoUser = allDemoUsers.find((u) => u.username.toLowerCase() === username.toLowerCase())

      if (!demoUser) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }

      // Build project memberships for this user
      const projects = DEMO_PROJECTS.map((project) => {
        const members = getDemoMembersForProject(project.id)
        const membership = members.find((m) => m.userId === demoUser.id)
        if (!membership) return null

        return {
          id: membership.id,
          roleId: membership.roleId,
          role: {
            id: membership.role.id,
            name: membership.role.name,
          },
          project: {
            id: project.id,
            name: project.name,
            key: project.key,
            color: project.color,
            roles: DEMO_ROLES.map((r) => ({
              id: r.id,
              name: r.name,
              position: r.position,
            })),
          },
        }
      }).filter(Boolean)

      return NextResponse.json({
        id: demoUser.id,
        username: demoUser.username,
        email: demoUser.email,
        name: demoUser.name,
        avatar: demoUser.avatar,
        avatarColor: null,
        isSystemAdmin: demoUser.isSystemAdmin,
        isActive: demoUser.isActive,
        createdAt: demoUser.createdAt.toISOString(),
        updatedAt: demoUser.updatedAt.toISOString(),
        projects,
        _count: { projects: projects.length },
      })
    }

    const user = await db.user.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
      select: {
        id: true,
        username: true,
        email: true,
        name: true,
        avatar: true,
        avatarColor: true,
        isSystemAdmin: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        projects: {
          select: {
            id: true, // membership ID for updating
            roleId: true,
            role: {
              select: {
                id: true,
                name: true,
              },
            },
            project: {
              select: {
                id: true,
                name: true,
                key: true,
                color: true,
                roles: {
                  where: { isDefault: true },
                  select: {
                    id: true,
                    name: true,
                    position: true,
                  },
                  orderBy: { position: 'asc' },
                },
              },
            },
          },
          orderBy: {
            project: { name: 'asc' },
          },
        },
        _count: {
          select: { projects: true },
        },
      },
    })

    if (!user) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    return NextResponse.json(user)
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (error.message.includes('Forbidden')) {
        return NextResponse.json({ error: error.message }, { status: 403 })
      }
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * PATCH /api/admin/users/[username] - Update a user
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    const currentUser = await requireSystemAdmin()
    const { username } = await params

    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      const allDemoUsers = [DEMO_USER, ...DEMO_TEAM_MEMBERS]
      const demoUser = allDemoUsers.find((u) => u.username.toLowerCase() === username.toLowerCase())
      if (!demoUser) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }
      const body = await request.json()
      return NextResponse.json({
        id: demoUser.id,
        username: demoUser.username,
        email: body.email ?? demoUser.email,
        name: body.name ?? demoUser.name,
        avatar: demoUser.avatar,
        isSystemAdmin: body.isSystemAdmin ?? demoUser.isSystemAdmin,
        isActive: body.isActive ?? demoUser.isActive,
        createdAt: demoUser.createdAt.toISOString(),
        updatedAt: new Date().toISOString(),
      })
    }

    // Look up the target user by username (case-insensitive)
    const existingUser = await db.user.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
    })

    if (!existingUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const body = await request.json()

    // Require reauth for admin privilege or active status changes (skip for undo/redo)
    if (('isSystemAdmin' in body || 'isActive' in body) && !isDemoMode() && !body.skipReauth) {
      if (!body.confirmPassword) {
        return NextResponse.json(
          { error: 'Password is required to confirm this action' },
          { status: 400 },
        )
      }
      const authError = await verifyReauth(
        currentUser.id,
        body.confirmPassword,
        body.totpCode,
        body.isRecoveryCode,
      )
      if (authError) return authError
    }

    // Prevent removing or disabling the last system admin (including self)
    const isRemovingAdmin = body.isSystemAdmin === false && existingUser.isSystemAdmin
    const isDisablingAdmin =
      body.isActive === false && existingUser.isSystemAdmin && existingUser.isActive
    if (isRemovingAdmin || isDisablingAdmin) {
      const adminCount = await db.user.count({
        where: { isSystemAdmin: true, isActive: true },
      })
      if (adminCount <= 1) {
        return NextResponse.json(
          { error: 'Cannot remove or disable the last system administrator' },
          { status: 400 },
        )
      }
    }

    const parsed = updateUserSchema.safeParse(body)

    if (!parsed.success) {
      console.error('Admin user update validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const updates = parsed.data

    // Check email uniqueness if being updated
    if (updates.email && updates.email !== existingUser.email) {
      const emailExists = await db.user.findUnique({
        where: { email: updates.email },
      })
      if (emailExists) {
        return NextResponse.json({ error: 'Email already in use' }, { status: 400 })
      }
    }

    // Validate and hash password if being updated
    let passwordHash: string | undefined
    if (updates.password) {
      const passwordValidation = validatePasswordStrength(updates.password)
      if (!passwordValidation.valid) {
        return NextResponse.json(
          { error: 'Password does not meet requirements', details: passwordValidation.errors },
          { status: 400 },
        )
      }
      passwordHash = await hashPassword(updates.password)
    }

    // Check if user is being promoted to system admin
    const becomingSystemAdmin = updates.isSystemAdmin === true && !existingUser.isSystemAdmin

    // Update user
    // If password is being changed, also update passwordChangedAt to invalidate existing sessions
    // and clear totpLastUsedAt to prevent replay protection from blocking the new login
    const user = await uniqueConflictToNull(
      db.user.update({
        where: { id: existingUser.id },
        data: {
          ...(updates.name && { name: updates.name }),
          ...(updates.email && { email: updates.email }),
          ...(passwordHash && {
            passwordHash,
            passwordChangedAt: new Date(),
            totpLastUsedAt: null,
          }),
          ...(updates.isSystemAdmin !== undefined && { isSystemAdmin: updates.isSystemAdmin }),
          ...(updates.isActive !== undefined && { isActive: updates.isActive }),
        },
        select: {
          id: true,
          username: true,
          email: true,
          name: true,
          avatar: true,
          isSystemAdmin: true,
          isActive: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    )

    if (!user) {
      // A concurrent request took the email between the check above and this update
      return NextResponse.json({ error: 'Email already in use' }, { status: 400 })
    }

    // If user became a system admin, ensure they have Admin role in all projects.
    // Record what changed so the client can undo exactly this promotion.
    // Skipped for the undo of a "Remove admin" (keepMemberships): that only
    // restores the flag, since removing admin did not touch the memberships.
    let membershipChanges: MembershipChanges | undefined
    if (becomingSystemAdmin && !updates.keepMemberships) {
      membershipChanges = { created: [], promoted: [] }
      // Get existing memberships with their role info
      const existingMemberships = await db.projectMember.findMany({
        where: { userId: existingUser.id },
        select: { id: true, projectId: true, roleId: true, role: { select: { name: true } } },
      })
      // Get all projects with their Admin role
      const allProjects = await db.project.findMany({
        select: {
          id: true,
          roles: {
            where: { name: 'Admin', isDefault: true },
            select: { id: true },
            take: 1,
          },
        },
      })

      for (const project of allProjects) {
        const adminRole = project.roles[0]
        if (!adminRole) continue

        const existing = existingMemberships.find((m) => m.projectId === project.id)
        if (!existing) {
          // Add user to projects they're not in
          // null: another request added the user to this project since the
          // memberships were read above. That membership is not this
          // promotion's to undo, so it is not reported.
          const created = await uniqueConflictToNull(
            db.projectMember.create({
              data: {
                userId: existingUser.id,
                projectId: project.id,
                roleId: adminRole.id,
              },
              select: { id: true },
            }),
          )
          if (created) membershipChanges.created.push(created.id)
        } else if (existing.role.name !== 'Admin' && existing.role.name !== 'Owner') {
          // Promote existing members below Admin to Admin
          await db.projectMember.update({
            where: { id: existing.id },
            data: { roleId: adminRole.id },
          })
          membershipChanges.promoted.push({
            membershipId: existing.id,
            previousRoleId: existing.roleId,
          })
        }
      }
    }

    // Undo of "Make admin": restore the memberships the promotion changed.
    // A plain "Remove admin" sends no revertMemberships and keeps them.
    if (isRemovingAdmin && updates.revertMemberships) {
      await revertAdminMemberships(existingUser.id, updates.revertMemberships)
    }

    // Emit user event for real-time updates
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: user.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        ...(updates.name && { name: updates.name }),
        ...(updates.isSystemAdmin !== undefined && { isSystemAdmin: updates.isSystemAdmin }),
        ...(updates.isActive !== undefined && { isActive: updates.isActive }),
        // If password was changed, signal client to sign out
        ...(passwordHash && { sessionInvalidated: true }),
      },
    })

    return NextResponse.json(membershipChanges ? { ...user, membershipChanges } : user)
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (error.message.includes('Forbidden')) {
        return NextResponse.json({ error: error.message }, { status: 403 })
      }
    }
    console.error('Failed to update user:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * DELETE /api/admin/users/[username] - Delete or disable a user
 * Query params:
 *   - permanent=true: Hard delete (permanently remove from database)
 *   - permanent=false or omitted: Soft delete (disable the account)
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ username: string }> },
) {
  try {
    const currentUser = await requireSystemAdmin()
    const { username } = await params
    const { searchParams } = new URL(request.url)
    const permanent = searchParams.get('permanent') === 'true'

    // Verify the admin's identity
    let body: { confirmPassword?: string; totpCode?: string; isRecoveryCode?: boolean } = {}
    try {
      body = await request.json()
    } catch {
      // No body is OK for demo mode
    }

    if (!isDemoMode()) {
      if (!body.confirmPassword) {
        return NextResponse.json(
          { error: 'Password is required to confirm this action' },
          { status: 400 },
        )
      }
      const authError = await verifyReauth(
        currentUser.id,
        body.confirmPassword,
        body.totpCode,
        body.isRecoveryCode,
      )
      if (authError) return authError
    }

    // Handle demo mode - return success without persisting
    if (isDemoMode()) {
      const allDemoUsers = [DEMO_USER, ...DEMO_TEAM_MEMBERS]
      const demoUser = allDemoUsers.find((u) => u.username.toLowerCase() === username.toLowerCase())
      if (!demoUser) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }
      if (demoUser.id === currentUser.id && demoUser.isSystemAdmin) {
        // In demo mode, the demo user is always the sole admin
        const demoAdminCount = [DEMO_USER, ...DEMO_TEAM_MEMBERS].filter(
          (u) => u.isSystemAdmin && u.isActive,
        ).length
        if (demoAdminCount <= 1) {
          return NextResponse.json(
            { error: 'Cannot delete the only system administrator account' },
            { status: 400 },
          )
        }
      }
      return NextResponse.json({ success: true, action: permanent ? 'deleted' : 'disabled' })
    }

    // Look up the target user by username (case-insensitive)
    const existingUser = await db.user.findFirst({
      where: { username: { equals: username, mode: 'insensitive' } },
    })

    if (!existingUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    // Prevent self-deletion only when the user is the sole system admin
    if (existingUser.id === currentUser.id) {
      if (existingUser.isSystemAdmin) {
        const adminCount = await db.user.count({
          where: { isSystemAdmin: true, isActive: true },
        })
        if (adminCount <= 1) {
          return NextResponse.json(
            { error: 'Cannot delete the only system administrator account' },
            { status: 400 },
          )
        }
      }
    }

    // Either way the user's session is rejected from now on. Tell their open
    // tabs to sign out (as PATCH does when it disables a user) instead of
    // leaving them on a UI whose next API call answers 401; emitting this also
    // ends the event streams they hold open.
    const tabId = request.headers.get('X-Tab-Id') || undefined

    if (permanent) {
      // Hard delete, in one transaction: everything goes, or it is refused with the reason
      const deletion = await deleteUserAccount(existingUser.id)
      if (!deletion.deleted) {
        return accountDeletionRefused(deletion.reason)
      }
      projectEvents.emitUserEvent({
        type: 'user.updated',
        userId: existingUser.id,
        tabId,
        timestamp: Date.now(),
        changes: { sessionInvalidated: true },
      })
      return NextResponse.json({ success: true, action: 'deleted' })
    } else {
      // Soft delete: deactivate the user
      await db.user.update({
        where: { id: existingUser.id },
        data: { isActive: false },
      })
      projectEvents.emitUserEvent({
        type: 'user.updated',
        userId: existingUser.id,
        tabId,
        timestamp: Date.now(),
        changes: { isActive: false, sessionInvalidated: true },
      })
      return NextResponse.json({ success: true, action: 'disabled' })
    }
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'Unauthorized') {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      if (error.message.includes('Forbidden')) {
        return NextResponse.json({ error: error.message }, { status: 403 })
      }
    }
    console.error('Failed to delete user:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
