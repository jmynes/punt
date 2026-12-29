import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  issueActivityUndoToken,
  MAX_ACTIVITY_UNDO_TOKENS,
  verifyActivityUndoTokens,
} from '@/lib/activity-undo'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { logTicketActivity } from '@/lib/audit'
import {
  requireAuth,
  requireMembership,
  requireProjectByKey,
  requireTicketPermission,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { withDeletedCreators } from '@/lib/deleted-users'
import { projectEvents } from '@/lib/events'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import { retireTicketNumber, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import { captureTicketSnapshot, TICKET_SNAPSHOT_VERSION } from '@/lib/ticket-snapshot'
import { findTicketForUpdate, updateTicket, updateTicketSchema } from '@/lib/ticket-update'
import { issueUndoToken } from '@/lib/undo-token'

/**
 * The body of the PATCH: the update, and for an undo the activity tokens of
 * the change it reverts. That change's history entries are deleted if, and
 * only if, the request does revert it (src/lib/activity-undo.ts). The field
 * exists here only: the other callers of `updateTicket` take no tokens.
 */
const patchTicketSchema = updateTicketSchema.extend({
  activityUndoTokens: z.array(z.string().min(1)).max(MAX_ACTIVITY_UNDO_TOKENS).optional(),
})

/**
 * GET /api/projects/[projectId]/tickets/[ticketId] - Get a single ticket
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: TICKET_SELECT_FULL,
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    const [withReporter] = await withDeletedCreators([transformTicket(ticket)])
    return NextResponse.json(withReporter)
  } catch (error) {
    return handleApiError(error, 'fetch ticket')
  }
}

/**
 * PATCH /api/projects/[projectId]/tickets/[ticketId] - Update a ticket
 * Requires project membership and the right to edit the ticket
 *
 * The update itself (the checks of the references, resolution and status
 * coupled, the placement, the sprint history, the activity entries and the
 * event) is `updateTicket` in src/lib/ticket-update.ts, which the chat tool
 * and the git hook call as well; see there for the body and the position
 * rules (`order`, `beforeTicketId`, `afterTicketId`).
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    const existingTicket = await findTicketForUpdate(projectId, ticketId)

    if (!existingTicket) {
      return notFoundError('Ticket')
    }

    // Check ticket edit permission (own ticket or any ticket)
    await requireTicketPermission(user.id, projectId, existingTicket.creatorId, 'edit')

    const body = await request.json()
    const parsed = patchTicketSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }
    const { activityUndoTokens, ...data } = parsed.data
    // Refused here, before anything is written, when one is not this user's
    const undoTokens = verifyActivityUndoTokens(activityUndoTokens, { projectId, userId: user.id })

    // Include tabId from header so the originating tab can skip the event
    const tabId = request.headers.get('X-Tab-Id') || undefined
    const updated = await updateTicket(user, projectId, existingTicket, data, {
      tabId,
      activityUndoTokens: undoTokens,
    })
    if ('invalid' in updated) {
      return badRequestError(updated.invalid)
    }
    const { ticket, activityIds, activityGroupId, changes } = updated

    return NextResponse.json({
      ...transformTicket(ticket),
      _activity: {
        activityIds,
        groupId: activityGroupId,
        // Lets this user take these entries back by reverting the change:
        // sent as `activityUndoTokens` with the request that undoes it
        undoToken: issueActivityUndoToken({
          projectId,
          userId: user.id,
          ticketId,
          activityIds,
          groupId: activityGroupId,
          changes,
        }),
      },
      // Where the ticket was and how it was resolved before this request, as
      // stored: a tab that was behind corrects its undo entry with it
      _previous: {
        columnId: existingTicket.columnId,
        order: existingTicket.order,
        resolution: existingTicket.resolution,
        resolvedAt: existingTicket.resolvedAt,
      },
    })
  } catch (error) {
    return handleApiError(error, 'update ticket')
  }
}

/**
 * DELETE /api/projects/[projectId]/tickets/[ticketId] - Delete a ticket
 * Requires project membership
 *
 * Answers `{ success: true, undoToken }`. The token holds the deleted ticket
 * and everything that was deleted with it, signed for the user who deleted it;
 * POST /tickets/restore takes it to undo the delete, once. It is null when the
 * server cannot sign (no auth secret): the delete then cannot be undone.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check if ticket exists and belongs to project, get creator for permission check
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: {
        id: true,
        number: true,
        creatorId: true,
        project: { select: { key: true } },
      },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    // Check ticket delete permission (own ticket or any ticket)
    await requireTicketPermission(user.id, projectId, ticket.creatorId, 'delete')

    // Before deletion, find tickets that this ticket blocks and log blocker_deleted
    const ticketKey = `${ticket.project.key}-${ticket.number}`
    const blocksLinks = await db.ticketLink.findMany({
      where: { fromTicketId: ticketId, linkType: 'blocks' },
      select: { toTicketId: true },
    })
    const isBlockedByLinks = await db.ticketLink.findMany({
      where: { toTicketId: ticketId, linkType: 'is_blocked_by' },
      select: { fromTicketId: true },
    })
    const blockedTicketIds = [
      ...blocksLinks.map((l) => l.toTicketId),
      ...isBlockedByLinks.map((l) => l.fromTicketId),
    ]

    // Capture everything the delete removes, then delete (cascades to watchers,
    // comments, attachments, links, etc.), in one transaction so the snapshot
    // is exactly what was deleted.
    const snapshot = await db.$transaction(async (tx) => {
      const captured = await captureTicketSnapshot(tx, projectId, ticketId)
      if (!captured) return null
      // The number goes with the ticket for good: make sure the project's
      // counter is past it, so it is never handed to another ticket
      await retireTicketNumber(tx, projectId, ticket.number)
      await tx.ticket.delete({ where: { id: ticketId } })
      return captured
      // Tickets deleted together arrive as one request each: let them queue
      // for a connection rather than fail
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
    if (!snapshot) {
      // Deleted by another request in the meantime
      return notFoundError('Ticket')
    }

    // What the delete writes on other tickets. Awaited, and remembered in the
    // snapshot: undoing the delete takes these entries back.
    const logOnBlockedTicket = async (
      blockedId: string,
      action: string,
      options: Parameters<typeof logTicketActivity>[3],
    ) => {
      const activityId = await logTicketActivity(blockedId, user.id, action, options)
      if (activityId) snapshot.blockedTicketActivityIds.push(activityId)
    }

    // Log blocker_deleted on all previously blocked tickets
    for (const blockedId of blockedTicketIds) {
      await logOnBlockedTicket(blockedId, 'blocker_deleted', {
        agent: user,
        field: 'blocker',
        oldValue: JSON.stringify({ ticketKey, ticketId }),
      })
    }

    // Check if any blocked ticket is now fully unblocked
    for (const blockedId of blockedTicketIds) {
      // After the blocking ticket is deleted, check remaining blockers
      const remainingBlockersOutward = await db.ticketLink.findMany({
        where: { toTicketId: blockedId, linkType: 'blocks' },
        select: { fromTicketId: true },
      })
      const remainingBlockersInward = await db.ticketLink.findMany({
        where: { fromTicketId: blockedId, linkType: 'is_blocked_by' },
        select: { toTicketId: true },
      })
      const allRemainingBlockerIds = [
        ...remainingBlockersOutward.map((l) => l.fromTicketId),
        ...remainingBlockersInward.map((l) => l.toTicketId),
      ]

      if (allRemainingBlockerIds.length === 0) {
        // No more blockers at all
        await logOnBlockedTicket(blockedId, 'unblocked', {
          agent: user,
          field: 'blocker',
        })
      } else {
        // Check if all remaining blockers are resolved
        const unresolvedBlockers = await db.ticket.count({
          where: {
            id: { in: allRemainingBlockerIds },
            resolution: null,
          },
        })
        if (unresolvedBlockers === 0) {
          await logOnBlockedTicket(blockedId, 'unblocked', {
            agent: user,
            field: 'blocker',
          })
        }
      }
    }

    // The only thing that can bring the ticket back: the snapshot, signed for
    // this user (see POST /tickets/restore)
    const undoToken = issueUndoToken(
      { kind: 'ticket', projectId, userId: user.id, version: TICKET_SNAPSHOT_VERSION },
      snapshot,
    )

    // Emit real-time event for other clients
    // Include tabId from header so the originating tab can skip the event
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.deleted',
      projectId,
      ticketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true, undoToken })
  } catch (error) {
    return handleApiError(error, 'delete ticket')
  }
}
