import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { ACTIVITY_UNDO_VERSION, type ActivityUndoData, verifyUndoToken } from '@/lib/undo-token'
import { claimUndoTokens } from '@/lib/undo-token-store'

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
 * A token works once: it is recorded as used in the transaction that deletes.
 * Sent again, it deletes nothing and the answer says so (`alreadyUndone`).
 *
 * Answers `{ deleted, alreadyUndone }`.
 *
 * Errors: 400 not a valid token (or one for another ticket), 403 issued to
 * another user or project, 410 expired or made by another version of the app.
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

    const token = verifyUndoToken<ActivityUndoData>(validation.data.undoToken, {
      kind: 'activity',
      projectId,
      userId: user.id,
      version: ACTIVITY_UNDO_VERSION,
    })
    const undo = token.data
    if (undo.ticketId !== ticketId) {
      return badRequestError('This undo is not valid')
    }

    const result = await db.$transaction(async (tx) => {
      // Each token works once: recorded in the transaction that deletes
      const used = await claimUndoTokens(tx, [token])
      if (used.has(token.id)) return { deleted: 0, alreadyUndone: true }

      // The entries the token names (by id, or by the group they were written
      // under), and only while they are still this user's
      const { count } = await tx.ticketActivity.deleteMany({
        where: {
          ticketId,
          userId: user.id,
          OR: [
            { id: { in: undo.activityIds } },
            ...(undo.groupId ? [{ groupId: undo.groupId }] : []),
          ],
        },
      })
      return { deleted: count, alreadyUndone: false }
    })

    return NextResponse.json(result)
  } catch (error) {
    return handleApiError(error, 'delete activity entries')
  }
}
