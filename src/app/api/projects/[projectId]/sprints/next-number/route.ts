import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { peekNextSprintNumber } from '@/lib/sprint-number'

type RouteParams = { params: Promise<{ projectId: string }> }

/**
 * GET /api/projects/[projectId]/sprints/next-number
 * The number the next sprint created in this project will get, so the UI can
 * show its default name ("Sprint N") before it exists. Does not reserve it.
 * Requires project membership
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    return NextResponse.json({ number: await peekNextSprintNumber(db, projectId) })
  } catch (error) {
    return handleApiError(error, 'fetch next sprint number')
  }
}
