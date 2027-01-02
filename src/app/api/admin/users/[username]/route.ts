import { NextResponse } from 'next/server'
import { z } from 'zod'
import { accountDeletionRefused, deleteUserAccount } from '@/lib/account-deletion'
import { handleApiError, uniqueConflictToNull } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { DEMO_TEAM_MEMBERS, DEMO_USER, isDemoMode } from '@/lib/demo/demo-config'
import { DEMO_PROJECTS, DEMO_ROLES, getDemoMembersForProject } from '@/lib/demo/demo-data'
import { projectEvents } from '@/lib/events'
import { hashPassword, validatePasswordStrength } from '@/lib/password'
import { changeUnderProjectLock } from '@/lib/permissions/locked-change'
import { keepsAnOwner, lockProjectMemberships, OWNER_ROLE } from '@/lib/project-owners'
import { requireReauth } from '@/lib/reauth'
import {
  isLastActiveSystemAdmin,
  LAST_ADMIN_ERROR,
  lockActiveSystemAdmins,
} from '@/lib/system-admins'
import { lockProjects, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'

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
 * Give a new system admin the Admin role in every project: add them where they
 * are no member, raise them where they rank below Admin. Owners stay Owners.
 *
 * One project at a time, each under its lock and decided by the membership as
 * it is then: another request may have added the user, or made them an Owner,
 * since the list of projects was read.
 *
 * @returns what was changed, so that the client can undo exactly this
 */
async function grantAdminMemberships(userId: string): Promise<MembershipChanges> {
  const changes: MembershipChanges = { created: [], promoted: [] }
  // Get all projects with their Admin role
  const projects = await db.project.findMany({
    select: {
      id: true,
      roles: {
        where: { name: 'Admin', isDefault: true },
        select: { id: true },
        take: 1,
      },
    },
  })

  for (const { id: projectId, roles } of projects) {
    const adminRoleId = roles[0]?.id
    if (!adminRoleId) continue

    // null: another request added the user to this project in the meantime.
    // That membership is not this promotion's to undo, so it is not reported.
    await uniqueConflictToNull(
      changeUnderProjectLock(projectId, async (tx) => {
        const existing = await tx.projectMember.findUnique({
          where: { userId_projectId: { userId, projectId } },
          select: { id: true, roleId: true, role: { select: { name: true } } },
        })
        if (!existing) {
          const { id } = await tx.projectMember.create({
            data: { userId, projectId, roleId: adminRoleId },
            select: { id: true },
          })
          return () => changes.created.push(id)
        }
        if (existing.role.name === 'Admin' || existing.role.name === OWNER_ROLE) return null
        await tx.projectMember.update({
          where: { id: existing.id },
          data: { roleId: adminRoleId },
        })
        return () =>
          changes.promoted.push({ membershipId: existing.id, previousRoleId: existing.roleId })
      }),
      // Reported once it is committed
    ).then((report) => report?.())
  }
  return changes
}

/**
 * Undo the membership side effects of a promotion to system admin: delete the
 * memberships it created and give back the roles it replaced. Only rows that
 * belong to the user are touched, and a role is only restored within the
 * membership's own project.
 *
 * The user may have become an Owner of one of the projects since. Both steps
 * would end that, so they are checked like any change of a member's role: a
 * membership that is the last Owner of its project is left as it is.
 *
 * @returns the keys of the projects whose membership was left
 */
async function revertAdminMemberships(
  userId: string,
  changes: MembershipChanges,
): Promise<string[]> {
  return db.$transaction(async (tx) => {
    const previousRoles = new Map(
      changes.promoted.map(({ membershipId, previousRoleId }) => [membershipId, previousRoleId]),
    )
    const memberships = await tx.projectMember.findMany({
      where: { id: { in: [...changes.created, ...previousRoles.keys()] }, userId },
      select: { id: true, projectId: true, project: { select: { key: true } } },
      orderBy: { project: { key: 'asc' } },
    })
    // Every project lock, then every membership lock: the order of all others
    const projectIds = memberships.map((membership) => membership.projectId)
    await lockProjects(tx, projectIds)
    await lockProjectMemberships(tx, projectIds)

    const kept: string[] = []
    for (const { id, projectId, project } of memberships) {
      const previousRoleId = previousRoles.get(id)
      if (previousRoleId !== undefined) {
        const previousRole = await tx.role.findFirst({
          where: { id: previousRoleId, projectId },
          select: { name: true },
        })
        if (!previousRole) continue
        if (previousRole.name !== OWNER_ROLE && !(await keepsAnOwner(tx, projectId, id))) {
          kept.push(project.key)
          continue
        }
        await tx.projectMember.updateMany({
          where: { id, projectId },
          data: { roleId: previousRoleId },
        })
      } else if (await keepsAnOwner(tx, projectId, id)) {
        await tx.projectMember.deleteMany({ where: { id, projectId } })
      } else {
        kept.push(project.key)
      }
    }
    return kept
  }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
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
      where: { username: equalsIgnoreCase(username) },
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
    return handleApiError(error, 'fetch user')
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
      where: { username: equalsIgnoreCase(username) },
    })

    if (!existingUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const body = (await request.json().catch(() => null)) ?? {}

    // Changing who is an admin, who can sign in, somebody's password or the
    // address their password resets are sent to needs the acting admin to
    // confirm their own credentials. Nothing in the body can waive that.
    // - Enable/disable and make/remove admin come in batches (bulk actions,
    //   undo/redo), so they also accept a recent confirmation: the
    //   `admin-users` grant from POST /api/me/reauth.
    // - A password reset and a change of email address need the credentials
    //   in this very request: either one hands the account to somebody else.
    const changesAccess = 'isSystemAdmin' in body || 'isActive' in body
    const resetsPassword = Boolean(body.password)
    const changesEmail = typeof body.email === 'string' && body.email !== existingUser.email
    if (changesAccess || resetsPassword || changesEmail) {
      const denied = await requireReauth(
        request,
        currentUser,
        {
          password: body.confirmPassword,
          totpCode: body.totpCode,
          isRecoveryCode: body.isRecoveryCode,
        },
        { grant: resetsPassword || changesEmail ? undefined : 'admin-users' },
      )
      if (denied) return denied
    }

    const parsed = updateUserSchema.safeParse(body)

    if (!parsed.success) {
      console.error('Admin user update validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const updates = parsed.data

    // Check email uniqueness if being updated (addresses are unique in any case)
    if (updates.email && updates.email !== existingUser.email) {
      const emailExists = await db.user.findFirst({
        where: { email: equalsIgnoreCase(updates.email), id: { not: existingUser.id } },
        select: { id: true },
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
    const isRemovingAdmin = updates.isSystemAdmin === false && existingUser.isSystemAdmin

    // Update user
    // If password is being changed, also update passwordChangedAt to invalidate existing sessions.
    // totpLastUsedAt is left alone: it is what stops the authenticator code of
    // the current time step from being accepted a second time.
    //
    // A change that can take an active administrator away (remove the flag,
    // disable the account) is decided and made under the lock that deleting a
    // user takes: of two such requests at the same moment, the second sees
    // what the first left and is refused if that is nobody.
    const takesAdminAway = updates.isSystemAdmin === false || updates.isActive === false
    const outcome = await uniqueConflictToNull(
      db.$transaction(async (tx) => {
        if (takesAdminAway) {
          const activeAdmins = await lockActiveSystemAdmins(tx)
          if (isLastActiveSystemAdmin(activeAdmins, existingUser.id)) {
            return 'last-admin' as const
          }
        }
        return tx.user.update({
          where: { id: existingUser.id },
          data: {
            ...(updates.name && { name: updates.name }),
            ...(updates.email && { email: updates.email }),
            ...(passwordHash && {
              passwordHash,
              passwordChangedAt: new Date(),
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
        })
      }),
    )

    if (!outcome) {
      // A concurrent request took the email between the check above and this update
      return NextResponse.json({ error: 'Email already in use' }, { status: 400 })
    }
    if (outcome === 'last-admin') {
      return NextResponse.json({ error: LAST_ADMIN_ERROR }, { status: 400 })
    }
    const user = outcome

    // If user became a system admin, ensure they have Admin role in all projects.
    // Record what changed so the client can undo exactly this promotion.
    // Skipped for the undo of a "Remove admin" (keepMemberships): that only
    // restores the flag, since removing admin did not touch the memberships.
    let membershipChanges: MembershipChanges | undefined
    if (becomingSystemAdmin && !updates.keepMemberships) {
      membershipChanges = await grantAdminMemberships(existingUser.id)
    }

    // Undo of "Make admin": restore the memberships the promotion changed.
    // A plain "Remove admin" sends no revertMemberships and keeps them.
    const ownedProjectsKept =
      isRemovingAdmin && updates.revertMemberships
        ? await revertAdminMemberships(existingUser.id, updates.revertMemberships)
        : []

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

    return NextResponse.json({
      ...user,
      ...(membershipChanges && { membershipChanges }),
      // Projects that would have been left without an Owner: the user keeps
      // that role there
      ...(ownedProjectsKept.length > 0 && { ownedProjectsKept }),
    })
  } catch (error) {
    return handleApiError(error, 'update user')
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

    // Verify the admin's identity: deleting a user needs the credentials in
    // this very request (no grant stands in for them)
    let body: { confirmPassword?: unknown; totpCode?: unknown; isRecoveryCode?: unknown } = {}
    try {
      body = (await request.json()) ?? {}
    } catch {
      // No body is OK for demo mode
    }

    const denied = await requireReauth(request, currentUser, {
      password: body.confirmPassword,
      totpCode: body.totpCode,
      isRecoveryCode: body.isRecoveryCode,
    })
    if (denied) return denied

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
      where: { username: equalsIgnoreCase(username) },
    })

    if (!existingUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    // Either way the user's session is rejected from now on. Tell their open
    // tabs to sign out (as PATCH does when it disables a user) instead of
    // leaving them on a UI whose next API call answers 401; emitting this also
    // ends the event streams they hold open.
    const tabId = request.headers.get('X-Tab-Id') || undefined

    if (permanent) {
      // Hard delete, in one transaction: everything goes, or it is refused with the reason
      // (The only active system administrator and the only owner of a project
      // are refused there, under a lock.)
      const deletion = await deleteUserAccount(existingUser.id, currentUser.id)
      if (!deletion.deleted) {
        return accountDeletionRefused(
          deletion,
          existingUser.id === currentUser.id ? 'own' : 'other',
        )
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
      // Soft delete: deactivate the user. Never the last active system
      // administrator: decided under the same lock as every other change that
      // can take one away.
      const refused = await db.$transaction(async (tx) => {
        const activeAdmins = await lockActiveSystemAdmins(tx)
        if (isLastActiveSystemAdmin(activeAdmins, existingUser.id)) return true
        await tx.user.update({
          where: { id: existingUser.id },
          data: { isActive: false },
        })
        return false
      })
      if (refused) {
        return NextResponse.json(
          { error: 'Cannot delete the only system administrator account' },
          { status: 400 },
        )
      }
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
    return handleApiError(error, 'delete user')
  }
}
