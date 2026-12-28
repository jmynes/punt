import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { type ActivityUndoData, redeemUndoToken } from '@/lib/undo-token'

const BatchDeleteSchema = z.object({
  undoToken: z.string().min(1),
})

/**
 * POST /api/projects/[projectId]/tickets/[ticketId]/activity/batch-delete
 * Take back the activity entries of a change that is being undone.
 *
 * Body: `{ undoToken }`, the `_activity.undoToken` that PATCH /tickets/[ticketId]
 * answered with. The entries to delete come from the token, which the server
 * signed for the user who made the change: a member cannot name entries to
 * delete, and cannot delete anyone else's.
 *
 * Errors: 400 not a valid token (or one for another ticket), 403 issued to
 * another user or project, 410 expired.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    // Parse and validate body
    const body = await request.json()
    const validation = BatchDeleteSchema.safeParse(body)
    if (!validation.success) {
      return validationError(validation)
    }

    const undo = redeemUndoToken<ActivityUndoData>(validation.data.undoToken, {
      kind: 'activity',
      projectId,
      userId: user.id,
    })
    if (undo.ticketId !== ticketId) {
      return badRequestError('This undo is not valid')
    }

    // The entries the token names (by id, or by the group they were written
    // under), and only while they are still this user's
    const result = await db.ticketActivity.deleteMany({
      where: {
        ticketId,
        userId: user.id,
        OR: [
          { id: { in: undo.activityIds } },
          ...(undo.groupId ? [{ groupId: undo.groupId }] : []),
        ],
      },
    })

    return NextResponse.json({ deleted: result.count })
  } catch (error) {
    return handleApiError(error, 'delete activity entries')
  }
}
