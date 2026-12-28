import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { directoryModeFor, seesEmailAddresses } from '@/lib/user-directory'

/**
 * GET /api/projects/[projectId]/available-users - Users who can be added to the project
 * Requires members.manage permission.
 *
 * Answers `{ mode, users }` (the rules are in `src/lib/user-directory.ts`):
 * - `mode: 'browse'`: active users who are not members yet, at most 20.
 *   A system admin gets email addresses and can search them. Anyone else
 *   (only where registration is closed) gets names and usernames.
 * - `mode: 'exact'`: no list. Where anyone can register, a project owner
 *   adds a person by exact username or email address (POST .../members).
 *
 * Query params:
 * - search: optional text to filter by (browse mode only)
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check permission to manage members
    await requirePermission(user.id, projectId, PERMISSIONS.MEMBERS_MANAGE)

    const mode = await directoryModeFor(user)
    if (mode === 'exact') {
      // Nothing to browse and nothing to search: not even a count
      return NextResponse.json({ mode, users: [] })
    }

    const withEmail = seesEmailAddresses(user)

    // Get search query
    const url = new URL(request.url)
    const search = url.searchParams.get('search')?.trim() || ''

    // Find active users not in the project
    const users = await db.user.findMany({
      where: {
        isActive: true,
        projects: { none: { projectId } },
        ...(search && {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { username: { contains: search, mode: 'insensitive' as const } },
            // Searching addresses tells whether one belongs to an account
            ...(withEmail ? [{ email: { contains: search, mode: 'insensitive' as const } }] : []),
          ],
        }),
      },
      select: {
        id: true,
        username: true,
        name: true,
        email: withEmail,
        avatar: true,
        avatarColor: true,
      },
      orderBy: { name: 'asc' },
      take: 20, // Limit results for performance
    })

    return NextResponse.json({ mode, users })
  } catch (error) {
    return handleApiError(error, 'fetch available users')
  }
}
