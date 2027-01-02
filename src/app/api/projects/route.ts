import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, rateLimitExceeded, uniqueConflictToNull } from '@/lib/api-utils'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { DEFAULT_ROLE_NAMES } from '@/lib/permissions'
import { createDefaultRolesForProject } from '@/lib/permissions/create-default-roles'
import { consumeRateLimit } from '@/lib/rate-limit'
import { getSystemSettings } from '@/lib/system-settings'

const createProjectSchema = z.object({
  name: z.string().min(1, 'Name is required'),
  key: z.string().min(1, 'Key is required').max(10).toUpperCase(),
  description: z.string().optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/, 'Invalid color format'),
})

/**
 * GET /api/projects - List projects
 * Users see only projects they're members of (system admins see all)
 */
export async function GET() {
  try {
    const user = await requireAuth()

    // System admins can see all projects
    if (user.isSystemAdmin) {
      const projects = await db.project.findMany({
        select: {
          id: true,
          name: true,
          key: true,
          color: true,
          description: true,
          createdAt: true,
          updatedAt: true,
          _count: {
            select: { tickets: true, members: true },
          },
        },
        orderBy: { name: 'asc' },
      })
      return NextResponse.json(projects.map((p) => ({ ...p, role: 'admin' })))
    }

    // Regular users only see projects they're members of
    const memberships = await db.projectMember.findMany({
      where: { userId: user.id },
      include: {
        project: {
          select: {
            id: true,
            name: true,
            key: true,
            color: true,
            description: true,
            createdAt: true,
            updatedAt: true,
            _count: {
              select: { tickets: true, members: true },
            },
          },
        },
        role: {
          select: {
            id: true,
            name: true,
            color: true,
            position: true,
          },
        },
      },
      orderBy: { project: { name: 'asc' } },
    })

    const projectsWithRole = memberships.map((m) => ({
      ...m.project,
      role: m.role.name, // Keep backwards compatible - return role name as string
      roleDetails: m.role, // Also include full role details
    }))

    return NextResponse.json(projectsWithRole)
  } catch (error) {
    return handleApiError(error, 'fetch projects')
  }
}

/**
 * POST /api/projects - Create a new project
 * Rate limited: 10 projects per hour per user
 */
export async function POST(request: Request) {
  try {
    const user = await requireAuth()

    // Rate limit project creation to prevent resource exhaustion. Per user:
    // the request headers are no identity, and a key that includes them gives
    // a new budget to whoever changes them.
    const rateLimit = await consumeRateLimit(user.id, 'projects/create')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = createProjectSchema.safeParse(body)

    if (!parsed.success) {
      console.error('Project creation validation error:', parsed.error.flatten())
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const { name, key, description, color } = parsed.data

    // Check if key is already taken
    const existingProject = await db.project.findUnique({
      where: { key },
    })

    if (existingProject) {
      return NextResponse.json({ error: 'Project key already exists' }, { status: 400 })
    }

    // Fetch system defaults to apply to new projects
    const systemSettings = await getSystemSettings()

    // Build project data with system defaults
    const projectData: Record<string, unknown> = {
      name,
      key,
      description,
      color,
      columns: {
        create: [
          { name: 'To Do', order: 0 },
          { name: 'In Progress', order: 1 },
          { name: 'Review', order: 2 },
          { name: 'Done', order: 3 },
        ],
      },
    }

    // Apply system defaults for branch template (only if not the built-in default)
    if (
      systemSettings.defaultBranchTemplate &&
      systemSettings.defaultBranchTemplate !== '{type}/{key}-{slug}'
    ) {
      projectData.branchTemplate = systemSettings.defaultBranchTemplate
    }

    // Apply system defaults for agent guidance
    if (systemSettings.defaultAgentGuidance) {
      projectData.agentGuidance = systemSettings.defaultAgentGuidance
    }

    // Apply system defaults for environment branches
    if (
      systemSettings.defaultEnvironmentBranches &&
      systemSettings.defaultEnvironmentBranches.length > 0
    ) {
      // Assign new IDs to avoid sharing IDs across projects
      const branches = systemSettings.defaultEnvironmentBranches.map((b: unknown) => {
        const branch = b as { environment: string; branchName: string; color?: string }
        return {
          id: crypto.randomUUID(),
          environment: branch.environment,
          branchName: branch.branchName,
          color: branch.color,
        }
      })
      projectData.environmentBranches = branches
    }

    // Apply system defaults for commit patterns
    if (systemSettings.defaultCommitPatterns && systemSettings.defaultCommitPatterns.length > 0) {
      const patterns = systemSettings.defaultCommitPatterns.map((p: unknown) => {
        const pattern = p as {
          pattern: string
          action: string
          isRegex?: boolean
          enabled?: boolean
          keywords?: string[]
        }
        return {
          id: crypto.randomUUID(),
          pattern: pattern.pattern,
          action: pattern.action,
          isRegex: pattern.isRegex,
          enabled: pattern.enabled,
          keywords: pattern.keywords,
        }
      })
      projectData.commitPatterns = patterns
    }

    // Create the project with its columns, settings, roles and first Owner, all
    // or nothing: there is never a project that nobody owns
    const created = await uniqueConflictToNull(
      db.$transaction(async (tx) => {
        const project = await tx.project.create({
          data: projectData as Parameters<typeof db.project.create>[0]['data'],
          select: {
            id: true,
            name: true,
            key: true,
            color: true,
            description: true,
            createdAt: true,
            updatedAt: true,
          },
        })

        // Create sprint settings seeded from system defaults. The story point
        // scale is left NULL ("use the global default"): a copy of today's default
        // would be the project's own scale, and later changes of the default
        // would no longer reach the project. It gets a value only when someone
        // picks a scale for the project (Project Settings > Sprints).
        await tx.projectSprintSettings.create({
          data: {
            projectId: project.id,
            defaultSprintDuration: systemSettings.defaultSprintDuration,
            autoCarryOverIncomplete: systemSettings.defaultAutoCarryOver,
            defaultStartTime: systemSettings.defaultSprintStartTime,
            defaultEndTime: systemSettings.defaultSprintEndTime,
          },
        })

        // Create default roles for the project
        const roleMap = await createDefaultRolesForProject(project.id, tx)
        const ownerRoleId = roleMap.get(DEFAULT_ROLE_NAMES.OWNER)
        const adminRoleId = roleMap.get(DEFAULT_ROLE_NAMES.ADMIN)

        if (!ownerRoleId || !adminRoleId) {
          // This should never happen, but handle it gracefully
          throw new Error('Failed to create default roles')
        }

        // Add the creator as an Owner
        const creatorMembership = await tx.projectMember.create({
          data: {
            userId: user.id,
            projectId: project.id,
            roleId: ownerRoleId,
          },
        })

        return { project, ownerRoleId, adminRoleId, creatorMembership }
      }),
    )

    if (!created) {
      // A concurrent request took the key between the check above and this insert
      return NextResponse.json({ error: 'Project key already exists' }, { status: 400 })
    }
    const { project, ownerRoleId, adminRoleId, creatorMembership } = created

    // Add all other system admins as Admin members
    const otherSystemAdmins = await db.user.findMany({
      where: {
        isSystemAdmin: true,
        isActive: true,
        id: { not: user.id },
      },
      select: { id: true },
    })

    // Track created memberships for SSE events
    const adminMemberships: Array<{ id: string; userId: string }> = []
    if (otherSystemAdmins.length > 0) {
      // Create memberships one by one to get IDs for SSE events
      for (const admin of otherSystemAdmins) {
        // null: a concurrent request (that user's promotion to system admin
        // adds them to every project) created the membership first
        const membership = await uniqueConflictToNull(
          db.projectMember.create({
            data: {
              userId: admin.id,
              projectId: project.id,
              roleId: adminRoleId,
            },
          }),
        )
        if (membership) adminMemberships.push({ id: membership.id, userId: admin.id })
      }
    }

    // Emit real-time events for other clients
    const tabId = request.headers.get('X-Tab-Id') || undefined

    // Emit project.created event for sidebar/project list updates
    projectEvents.emitProjectEvent({
      type: 'project.created',
      projectId: project.id,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    // Emit member.added event for the creator (for admin profile updates)
    projectEvents.emitMemberEvent({
      type: 'member.added',
      memberId: creatorMembership.id,
      targetUserId: user.id,
      projectId: project.id,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
      changes: {
        roleId: ownerRoleId,
        roleName: 'Owner',
      },
    })

    // Emit member.added events for other system admins (for admin profile updates)
    for (const membership of adminMemberships) {
      projectEvents.emitMemberEvent({
        type: 'member.added',
        memberId: membership.id,
        targetUserId: membership.userId,
        projectId: project.id,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
        changes: {
          roleId: adminRoleId,
          roleName: 'Admin',
        },
      })
    }

    return NextResponse.json(
      {
        ...project,
        role: 'Owner', // Backwards compatible
        roleDetails: {
          id: ownerRoleId,
          name: 'Owner',
          color: '#f59e0b',
          position: 0,
        },
      },
      { status: 201 },
    )
  } catch (error) {
    return handleApiError(error, 'create project')
  }
}
