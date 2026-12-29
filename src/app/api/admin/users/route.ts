import { NextResponse } from 'next/server'
import { z } from 'zod'
import { deleteUserAccount, describeAccountDeletionRefusal } from '@/lib/account-deletion'
import {
  badRequestError,
  handleApiError,
  passwordValidationError,
  rateLimitExceeded,
  uniqueConflictToNull,
  validationError,
} from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { isDemoMode } from '@/lib/demo/demo-config'
import { projectEvents } from '@/lib/events'
import { hashPassword, validatePasswordStrength } from '@/lib/password'
import { USER_SELECT_ADMIN_LIST, USER_SELECT_CREATED } from '@/lib/prisma-selects'
import { consumeRateLimit } from '@/lib/rate-limit'
import { requireReauth } from '@/lib/reauth'

const createUserSchema = z.object({
  username: z
    .string()
    .min(3, 'Username must be at least 3 characters')
    .max(30)
    .regex(
      /^[a-zA-Z0-9_-]+$/,
      'Username can only contain letters, numbers, underscores, and hyphens',
    ),
  email: z.string().email().optional().or(z.literal('')),
  name: z.string().min(1, 'Name is required'),
  password: z.string().min(1, 'Password is required'),
  isSystemAdmin: z.boolean().optional().default(false),
  confirmPassword: z.string().min(1, 'Your password is required to confirm this action'),
  totpCode: z.string().optional(),
  isRecoveryCode: z.boolean().optional(),
})

/**
 * GET /api/admin/users - List all users
 * Query params:
 *   - search: filter by name or email
 *   - sort: 'name' | 'lastLoginAt' | 'createdAt' (default: 'name')
 *   - sortDir: 'asc' | 'desc' (default: 'asc')
 *   - role: 'all' | 'admin' | 'standard' (default: 'all')
 *   - minProjects: minimum number of projects
 *   - maxProjects: maximum number of projects
 */
export async function GET(request: Request) {
  try {
    await requireSystemAdmin()

    const { searchParams } = new URL(request.url)
    const search = searchParams.get('search') || ''
    const sort = searchParams.get('sort') || 'name'
    const sortDir = searchParams.get('sortDir') || 'asc'
    const role = searchParams.get('role') || 'all'
    const minProjects = searchParams.get('minProjects')
    const maxProjects = searchParams.get('maxProjects')

    // Build where clause
    type WhereClause = {
      OR?: Array<
        | { name: { contains: string; mode: 'insensitive' } }
        | { email: { contains: string; mode: 'insensitive' } }
      >
      isSystemAdmin?: boolean
    }
    const where: WhereClause = {}

    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ]
    }

    if (role === 'admin') {
      where.isSystemAdmin = true
    } else if (role === 'standard') {
      where.isSystemAdmin = false
    }

    // Build orderBy clause
    type OrderByField = 'name' | 'lastLoginAt' | 'createdAt'
    const validSortFields: OrderByField[] = ['name', 'lastLoginAt', 'createdAt']
    const sortField: OrderByField = validSortFields.includes(sort as OrderByField)
      ? (sort as OrderByField)
      : 'name'
    const sortDirection = sortDir === 'desc' ? 'desc' : 'asc'

    const users = await db.user.findMany({
      where,
      select: USER_SELECT_ADMIN_LIST,
      orderBy: { [sortField]: sortDirection },
    })

    // Filter by project count (done in JS since Prisma doesn't support _count filtering)
    let filteredUsers = users
    if (minProjects !== null && minProjects !== '') {
      const min = parseInt(minProjects, 10)
      if (!Number.isNaN(min)) {
        filteredUsers = filteredUsers.filter((u) => u._count.projects >= min)
      }
    }
    if (maxProjects !== null && maxProjects !== '') {
      const max = parseInt(maxProjects, 10)
      if (!Number.isNaN(max)) {
        filteredUsers = filteredUsers.filter((u) => u._count.projects <= max)
      }
    }

    // Map raw key fields to boolean flags (never expose actual keys)
    const safeUsers = filteredUsers.map(
      ({ mcpApiKey, anthropicApiKey, claudeSessionEncrypted, ...user }) => ({
        ...user,
        hasMcpApiKey: Boolean(mcpApiKey),
        hasClaudeChat: Boolean(anthropicApiKey || claudeSessionEncrypted),
      }),
    )

    return NextResponse.json(safeUsers)
  } catch (error) {
    return handleApiError(error, 'list users')
  }
}

/**
 * POST /api/admin/users - Create a new user
 */
export async function POST(request: Request) {
  try {
    const admin = await requireSystemAdmin()

    // Rate limiting, per admin: the request headers are no identity
    const rateLimit = await consumeRateLimit(admin.id, 'admin/users')
    if (!rateLimit.allowed) {
      return rateLimitExceeded(rateLimit)
    }

    const body = await request.json()
    const parsed = createUserSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const {
      username,
      email,
      name,
      password,
      isSystemAdmin,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    } = parsed.data

    // Verify the admin's password (and 2FA if enabled)
    const authError = await requireReauth(request, admin, {
      password: confirmPassword,
      totpCode,
      isRecoveryCode,
    })
    if (authError) return authError

    // Validate password strength
    const passwordValidation = validatePasswordStrength(password)
    if (!passwordValidation.valid) {
      return passwordValidationError(passwordValidation.errors)
    }

    // Check if username already exists (case-insensitive)
    const existingUsername = await db.user.findFirst({
      where: { username: equalsIgnoreCase(username) },
    })

    if (existingUsername) {
      return badRequestError('Username already exists')
    }

    // Check if email already exists (only if provided), in any case
    if (email) {
      const existingEmail = await db.user.findFirst({
        where: { email: equalsIgnoreCase(email) },
        select: { id: true },
      })

      if (existingEmail) {
        return badRequestError('Email already exists')
      }
    }

    // Hash password and create user
    const passwordHash = await hashPassword(password)

    const user = await uniqueConflictToNull(
      db.user.create({
        data: {
          username,
          email: email || null,
          name,
          passwordHash,
          isSystemAdmin,
          isActive: true,
        },
        select: USER_SELECT_CREATED,
      }),
    )

    if (!user) {
      // A concurrent request created the same username or email between the
      // checks above and this insert. Answer as those checks would have.
      const takenUsername = await db.user.findFirst({
        where: { username: equalsIgnoreCase(username) },
        select: { id: true },
      })
      return badRequestError(takenUsername ? 'Username already exists' : 'Email already exists')
    }

    // If user is a system admin, add them to all existing projects
    if (isSystemAdmin) {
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

      for (const project of projects) {
        const adminRole = project.roles[0]
        if (adminRole) {
          // null: a project created at the same moment already added this
          // new system admin (project creation adds every system admin)
          await uniqueConflictToNull(
            db.projectMember.create({
              data: {
                userId: user.id,
                projectId: project.id,
                roleId: adminRole.id,
              },
            }),
          )
        }
      }
    }

    return NextResponse.json(user, { status: 201 })
  } catch (error) {
    return handleApiError(error, 'create user')
  }
}

/** How many users one bulk delete may name. */
const MAX_BULK_DELETE = 100

const deleteUsersSchema = z.object({
  usernames: z
    .array(z.string().min(1).max(100))
    .min(1, 'Name at least one user')
    .max(MAX_BULK_DELETE, `At most ${MAX_BULK_DELETE} users can be deleted at once`),
  confirmPassword: z.unknown().optional(),
  totpCode: z.unknown().optional(),
  isRecoveryCode: z.unknown().optional(),
})

type DeleteResult =
  | { username: string; deleted: true; id: string }
  | { username: string; deleted: false; error: string; projectKeys?: string[] }

/**
 * DELETE /api/admin/users - Permanently delete several users
 * Requires system admin, and the admin's password (plus a two-factor code if
 * the admin has 2FA) in this request: `{ usernames, confirmPassword, totpCode?,
 * isRecoveryCode? }`. A recent confirmation (the `admin-users` grant) does not
 * stand in for it, exactly as for DELETE /api/admin/users/[username].
 *
 * One request for all of them, because a two-factor code confirms a single
 * request: a request per user could never delete the second one.
 *
 * Each user is deleted in a transaction of their own (`deleteUserAccount`), so
 * one that is refused (the last system administrator, the only owner of a
 * project) does not hold back the others. Answers 200 with `results`: one
 * entry per user asked for, saying whether it was deleted and, if not, why.
 * The admin's own account, if it is among them, is taken last.
 */
export async function DELETE(request: Request) {
  try {
    const currentUser = await requireSystemAdmin()

    const body = await request.json().catch(() => null)
    const parsed = deleteUsersSchema.safeParse(body)
    if (!parsed.success) {
      return validationError(parsed)
    }

    const denied = await requireReauth(request, currentUser, {
      password: parsed.data.confirmPassword,
      totpCode: parsed.data.totpCode,
      isRecoveryCode: parsed.data.isRecoveryCode,
    })
    if (denied) return denied

    // One entry per user, however often and in whatever case they were named
    const usernames = [
      ...new Map(parsed.data.usernames.map((name) => [name.toLowerCase(), name])).values(),
    ]

    // Demo mode keeps no users on the server: nothing to delete
    if (isDemoMode()) {
      return NextResponse.json({
        results: usernames.map((username) => ({ username, deleted: true, id: username })),
      })
    }

    const tabId = request.headers.get('X-Tab-Id') || undefined
    const found = await Promise.all(
      usernames.map(async (username) => ({
        username,
        user: await db.user.findFirst({
          where: { username: equalsIgnoreCase(username) },
          select: { id: true, username: true },
        }),
      })),
    )
    // The admin's own account last: if only one administrator can go, it is
    // the other one, and the admin who asked is still there to see the result
    const ordered = [
      ...found.filter((entry) => entry.user?.id !== currentUser.id),
      ...found.filter((entry) => entry.user?.id === currentUser.id),
    ]

    const outcome = new Map<string, DeleteResult>()
    // One at a time: each deletion locks the administrators and the
    // memberships of the projects its user owns
    for (const { username, user } of ordered) {
      if (!user) {
        outcome.set(username, { username, deleted: false, error: 'User not found' })
        continue
      }
      const deletion = await deleteUserAccount(user.id, currentUser.id)
      if (deletion.deleted) {
        // The user's session is rejected from now on: tell their open tabs to
        // sign out, which also ends the event streams they hold open
        projectEvents.emitUserEvent({
          type: 'user.updated',
          userId: user.id,
          tabId,
          timestamp: Date.now(),
          changes: { sessionInvalidated: true },
        })
        outcome.set(username, { username: user.username, deleted: true, id: user.id })
        continue
      }
      if (deletion.reason === 'gone') {
        // Deleted by another request in the meantime
        outcome.set(username, { username: user.username, deleted: false, error: 'User not found' })
        continue
      }
      const { error, projectKeys } = describeAccountDeletionRefusal(
        deletion,
        user.id === currentUser.id ? 'own' : 'other',
      )
      outcome.set(username, {
        username: user.username,
        deleted: false,
        error,
        ...(projectKeys ? { projectKeys } : {}),
      })
    }

    // In the order they were asked for
    return NextResponse.json({ results: usernames.map((username) => outcome.get(username)) })
  } catch (error) {
    return handleApiError(error, 'delete users')
  }
}
