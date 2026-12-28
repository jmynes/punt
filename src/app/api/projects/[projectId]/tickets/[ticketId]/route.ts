import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  issueActivityUndoToken,
  MAX_ACTIVITY_UNDO_TOKENS,
  takeBackActivity,
  verifyActivityUndoTokens,
} from '@/lib/activity-undo'
import { isApiError } from '@/lib/api-errors'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import {
  computeTicketChanges,
  createActivityGroupId,
  logBatchChanges,
  logTicketActivity,
} from '@/lib/audit'
import {
  requireAuth,
  requireMembership,
  requireProjectByKey,
  requireTicketPermission,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { TICKET_SELECT_FULL, transformTicket } from '@/lib/prisma-selects'
import {
  getTicketUpdateEventType,
  resolveResolutionColumnCoupling,
  trackSprintChange,
  validateColumnInProject,
  validateLabelsInProject,
  validateMemberships,
  validateParentForUpdate,
  validateProjectMembership,
  validateSprintInProject,
  validateSprintNotCompletedUnresolved,
} from '@/lib/ticket-mutations-server'
import {
  lockProject,
  retireTicketNumber,
  TICKET_ALLOCATION_TRANSACTION_OPTIONS,
} from '@/lib/ticket-number'
import type { TicketPlacement } from '@/lib/ticket-order'
import { placeTickets } from '@/lib/ticket-positions'
import { captureTicketSnapshot, TICKET_SNAPSHOT_VERSION } from '@/lib/ticket-snapshot'
import { issueUndoToken } from '@/lib/undo-token'
import { type IssueType, type Priority, RESOLUTIONS } from '@/types'

const updateTicketSchema = z.object({
  title: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
  type: z.enum(['epic', 'story', 'task', 'bug', 'subtask']).optional(),
  priority: z.enum(['lowest', 'low', 'medium', 'high', 'highest', 'critical']).optional(),
  columnId: z.string().min(1).optional(),
  // Where the ticket goes. `order` is the rank in the project, as stored and
  // returned; the two neighbours name a ticket to land directly above or below.
  // The server works out every position (src/lib/ticket-positions.ts).
  order: z.number().optional(),
  beforeTicketId: z.string().min(1).optional(),
  afterTicketId: z.string().min(1).optional(),
  assigneeId: z.string().nullable().optional(),
  reporterId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  storyPoints: z.number().nullable().optional(),
  estimate: z.string().nullable().optional(),
  resolution: z.enum(RESOLUTIONS).nullable().optional(),
  // No `resolvedAt`: when a ticket was resolved follows from its resolution
  // (resolveResolutionColumnCoupling) and is never taken from the request.
  // The web client still sends the field; like any unknown key it is dropped.
  startDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : val === null ? null : undefined)),
  dueDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : val === null ? null : undefined)),
  environment: z.string().nullable().optional(),
  affectedVersion: z.string().nullable().optional(),
  fixVersion: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional(),
  watcherIds: z.array(z.string()).optional(),
  // Undo: the activity tokens of the change this request reverts. Its history
  // entries are deleted if, and only if, the request does revert it
  // (src/lib/activity-undo.ts).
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

    return NextResponse.json(transformTicket(ticket))
  } catch (error) {
    return handleApiError(error, 'fetch ticket')
  }
}

/**
 * PATCH /api/projects/[projectId]/tickets/[ticketId] - Update a ticket
 * Requires project membership
 *
 * Position: the ticket moves when the column changes or when one of `order`
 * (its rank in the project), `beforeTicketId` or `afterTicketId` (a ticket of
 * the project to land directly above or below) is given. A column change
 * without a position puts it at the bottom of the new column. The tickets it
 * passes are renumbered in the same transaction, so no two tickets of a
 * column ever share a position; the answer carries the ticket's final `order`.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check if ticket exists and belongs to project, get creator for permission check
    // Select all mutable fields for audit trail diffing
    const existingTicket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: {
        id: true,
        title: true,
        description: true,
        type: true,
        priority: true,
        columnId: true,
        order: true,
        assigneeId: true,
        creatorId: true,
        sprintId: true,
        parentId: true,
        storyPoints: true,
        estimate: true,
        resolution: true,
        resolvedAt: true,
        startDate: true,
        dueDate: true,
        environment: true,
        affectedVersion: true,
        fixVersion: true,
        column: { select: { name: true, icon: true, color: true } },
        assignee: {
          select: { id: true, name: true, username: true, avatar: true, avatarColor: true },
        },
        sprint: { select: { name: true } },
        labels: { select: { id: true } },
      },
    })

    if (!existingTicket) {
      return notFoundError('Ticket')
    }

    // Check ticket edit permission (own ticket or any ticket)
    await requireTicketPermission(user.id, projectId, existingTicket.creatorId, 'edit')

    const body = await request.json()
    const parsed = updateTicketSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const {
      labelIds,
      watcherIds,
      reporterId,
      order: requestedOrder,
      beforeTicketId,
      afterTicketId,
      activityUndoTokens,
      ...updateData
    } = parsed.data

    // Refused here, before anything is written, when one is not this user's
    const undoTokens = verifyActivityUndoTokens(activityUndoTokens, { projectId, userId: user.id })

    // A neighbour must be another ticket of this project. Checked before
    // anything is written; the placement checks again under the project lock.
    if (beforeTicketId !== undefined && afterTicketId !== undefined) {
      return badRequestError('Give only one of beforeTicketId and afterTicketId')
    }
    const neighbourId = beforeTicketId ?? afterTicketId
    if (neighbourId !== undefined) {
      if (neighbourId === ticketId) {
        return badRequestError('A ticket cannot be placed next to itself')
      }
      const neighbour = await db.ticket.findFirst({
        where: { id: neighbourId, projectId },
        select: { id: true },
      })
      if (!neighbour) {
        return badRequestError('Neighbour ticket not found or does not belong to project')
      }
    }

    // If changing column, verify new column belongs to project
    if (updateData.columnId && updateData.columnId !== existingTicket.columnId) {
      const column = await validateColumnInProject(updateData.columnId, projectId)
      if (!column) {
        return badRequestError('Column not found or does not belong to project')
      }
    }

    // Validate parentId: prevent self-referencing and circular parent chains
    if (updateData.parentId !== undefined && updateData.parentId !== null) {
      const parentError = await validateParentForUpdate(updateData.parentId, projectId, ticketId)
      if (parentError) {
        return badRequestError(parentError)
      }
    }

    // Prevent changing type to subtask if ticket has children
    if (updateData.type === 'subtask' && existingTicket.type !== 'subtask') {
      const childCount = await db.ticket.count({
        where: { parentId: ticketId },
      })
      if (childCount > 0) {
        return badRequestError('Cannot make a ticket with subtasks into a subtask')
      }
    }

    // Validate assigneeId is a project member (if provided and not null)
    if (updateData.assigneeId !== undefined && updateData.assigneeId !== null) {
      const membership = await validateProjectMembership(updateData.assigneeId, projectId)
      if (!membership) {
        return badRequestError('Assignee must be a project member')
      }
    }

    // Validate reporterId is a project member (if provided and not null)
    if (reporterId !== undefined && reporterId !== null) {
      const membership = await validateProjectMembership(reporterId, projectId)
      if (!membership) {
        return badRequestError('Reporter must be a project member')
      }
    }

    // Validate all watcherIds are project members (if provided)
    if (watcherIds !== undefined && watcherIds.length > 0) {
      const invalidWatchers = await validateMemberships(watcherIds, projectId)
      if (invalidWatchers.length > 0) {
        return badRequestError('All watchers must be project members')
      }
    }

    // Validate all labelIds belong to this project (if provided)
    if (labelIds !== undefined && labelIds.length > 0) {
      const invalidLabels = await validateLabelsInProject(labelIds, projectId)
      if (invalidLabels.length > 0) {
        return badRequestError('Label not found or does not belong to project')
      }
    }

    // If changing sprint, verify the new sprint belongs to this project
    if (
      updateData.sprintId !== undefined &&
      updateData.sprintId !== null &&
      updateData.sprintId !== existingTicket.sprintId
    ) {
      const sprint = await validateSprintInProject(updateData.sprintId, projectId)
      if (!sprint) {
        return badRequestError('Sprint not found or does not belong to project')
      }
    }

    // Build update data, filtering out undefined values
    const dbUpdateData: Record<string, unknown> = {}

    // Handle scalar fields
    for (const [key, value] of Object.entries(updateData)) {
      if (value !== undefined) {
        dbUpdateData[key] = value
      }
    }

    // Map reporterId to creatorId (API uses "reporter", DB uses "creator")
    if (reporterId !== undefined) {
      dbUpdateData.creatorId = reporterId
    }

    // Cast type and priority if provided
    if (dbUpdateData.type) {
      dbUpdateData.type = dbUpdateData.type as IssueType
    }
    if (dbUpdateData.priority) {
      dbUpdateData.priority = dbUpdateData.priority as Priority
    }

    // Auto-couple resolution ↔ column status
    const coupling = await resolveResolutionColumnCoupling({
      targetColumnId: dbUpdateData.columnId as string | undefined,
      existingResolution: existingTicket.resolution,
      existingColumnName: existingTicket.column.name,
      newResolution: dbUpdateData.resolution as string | null | undefined,
      projectId,
    })

    // Apply coupling results
    if (coupling.resolution !== undefined) dbUpdateData.resolution = coupling.resolution
    if (coupling.resolvedAt !== undefined) dbUpdateData.resolvedAt = coupling.resolvedAt
    if (coupling.columnId !== undefined) dbUpdateData.columnId = coupling.columnId

    // Handle labels relation
    if (labelIds !== undefined) {
      dbUpdateData.labels = {
        set: labelIds.map((id) => ({ id })),
      }
    }

    // Validate: prevent assigning unresolved tickets to completed sprints
    const newSprintId = updateData.sprintId
    if (
      newSprintId !== undefined &&
      newSprintId !== null &&
      newSprintId !== existingTicket.sprintId
    ) {
      const effectiveResolution =
        dbUpdateData.resolution !== undefined
          ? (dbUpdateData.resolution as string | null)
          : existingTicket.resolution
      const sprintError = await validateSprintNotCompletedUnresolved(
        newSprintId as string,
        projectId,
        effectiveResolution,
      )
      if (sprintError) {
        return badRequestError(sprintError)
      }
    }

    // Validate: prevent clearing resolution on a ticket already in a completed sprint
    if (
      dbUpdateData.resolution === null &&
      existingTicket.resolution &&
      (newSprintId === undefined || newSprintId === existingTicket.sprintId) &&
      existingTicket.sprintId
    ) {
      const currentSprint = await db.sprint.findFirst({
        where: { id: existingTicket.sprintId, projectId },
        select: { status: true },
      })
      if (currentSprint?.status === 'completed') {
        return badRequestError(
          'Cannot clear the resolution of a ticket in a completed sprint. ' +
            'Remove the ticket from the completed sprint first, or set a different resolution.',
        )
      }
    }

    // Where the ticket goes, if it moves. Positions are never written here:
    // placeTickets() computes them for the whole project under its lock.
    const targetColumnId = dbUpdateData.columnId as string | undefined
    const columnChanges = targetColumnId !== undefined && targetColumnId !== existingTicket.columnId
    const column = columnChanges ? { columnId: targetColumnId } : {}
    let placement: TicketPlacement | null = null
    if (beforeTicketId !== undefined) {
      placement = { ticketIds: [ticketId], ...column, beforeTicketId }
    } else if (afterTicketId !== undefined) {
      placement = { ticketIds: [ticketId], ...column, afterTicketId }
    } else if (
      requestedOrder !== undefined &&
      (columnChanges || Math.trunc(requestedOrder) !== existingTicket.order)
    ) {
      placement = { ticketIds: [ticketId], ...column, rank: requestedOrder }
    } else if (columnChanges) {
      // A status change: the bottom of the new column
      placement = { ticketIds: [ticketId], ...column }
    }

    // Everything the request writes, in one transaction: a request that fails
    // part-way leaves nothing behind. Nothing is written before this point.
    const ticketPlacement = placement
    // The fields whose change this request takes back (undo): no history is
    // written for those
    let takenBack = new Set<string>()
    const ticket = await db
      .$transaction(async (tx) => {
        // The project's lock first, as every writer of its tickets takes it
        // (placeTickets), so that two requests cannot wait for each other
        await lockProject(tx, projectId)

        const undone = await takeBackActivity(
          tx,
          undoTokens,
          new Map([
            [ticketId, { ...dbUpdateData, ...(labelIds !== undefined && { labels: labelIds }) }],
          ]),
        )
        takenBack = undone.get(ticketId) ?? takenBack

        if (ticketPlacement) {
          await placeTickets(tx, projectId, [ticketPlacement])
        }

        // Watchers: replace the list
        if (watcherIds !== undefined) {
          await tx.ticketWatcher.deleteMany({ where: { ticketId } })
          if (watcherIds.length > 0) {
            await tx.ticketWatcher.createMany({
              data: watcherIds.map((userId) => ({ ticketId, userId })),
              // An id listed twice would otherwise fail the whole update on
              // the unique key
              skipDuplicates: true,
            })
          }
        }

        // Track sprint history when sprintId changes
        await trackSprintChange(ticketId, existingTicket.sprintId, newSprintId, tx)

        return tx.ticket.update({
          where: { id: ticketId },
          data: dbUpdateData,
          select: TICKET_SELECT_FULL,
        })
      }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
      .catch((dbError) => {
        if (!isApiError(dbError)) {
          console.error('Prisma update error:', dbError)
          console.error('Update data was:', JSON.stringify(dbUpdateData, null, 2))
        }
        throw dbError
      })

    // Log changes to audit trail (fire-and-forget)
    const oldSnapshot: Record<string, unknown> = {
      title: existingTicket.title,
      description: existingTicket.description,
      type: existingTicket.type,
      priority: existingTicket.priority,
      columnId: existingTicket.columnId,
      assigneeId: existingTicket.assigneeId,
      creatorId: existingTicket.creatorId,
      sprintId: existingTicket.sprintId,
      parentId: existingTicket.parentId,
      storyPoints: existingTicket.storyPoints,
      estimate: existingTicket.estimate,
      resolution: existingTicket.resolution,
      startDate: existingTicket.startDate,
      dueDate: existingTicket.dueDate,
      environment: existingTicket.environment,
      affectedVersion: existingTicket.affectedVersion,
      fixVersion: existingTicket.fixVersion,
    }

    // Build audit update data, handling labels specially
    const auditUpdateData: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(dbUpdateData)) {
      if (value !== undefined && key !== 'labels') {
        auditUpdateData[key] = value
      }
    }

    // Track label changes separately
    if (labelIds !== undefined) {
      const oldLabelIds = existingTicket.labels.map((l) => l.id).sort()
      const newLabelIds = [...labelIds].sort()
      auditUpdateData.labels = newLabelIds
      oldSnapshot.labels = oldLabelIds
    }

    const changes = computeTicketChanges(oldSnapshot, auditUpdateData).filter(
      (change) => !takenBack.has(change.field),
    )
    // Pre-generate groupId for activity tracking (used by undo system)
    const activityGroupId = changes.length > 1 ? createActivityGroupId() : null
    let activityIds: string[] = []

    if (changes.length > 0) {
      // Resolve raw IDs to human-readable names and metadata before storing in the audit trail.
      // The updated `ticket` has the new related records; the existing query has the old ones.
      // Store JSON metadata for rich display (icons, avatars, etc.)
      const resolvedChanges = changes.map((change) => {
        if (change.field === 'columnId') {
          // Store column metadata as JSON for rendering icons in activity timeline
          return {
            field: 'status',
            oldValue: existingTicket.column
              ? JSON.stringify({
                  name: existingTicket.column.name,
                  icon: existingTicket.column.icon,
                  color: existingTicket.column.color,
                })
              : change.oldValue,
            newValue: ticket.column
              ? JSON.stringify({
                  name: ticket.column.name,
                  icon: ticket.column.icon,
                  color: ticket.column.color,
                })
              : change.newValue,
          }
        }
        if (change.field === 'assigneeId') {
          // Store just the user ID - will be resolved to full user data at query time
          return {
            field: 'assignee',
            oldValue: existingTicket.assigneeId ?? null,
            newValue: ticket.assigneeId ?? null,
          }
        }
        if (change.field === 'sprintId') {
          return {
            field: 'sprint',
            oldValue: existingTicket.sprint?.name ?? change.oldValue,
            newValue: ticket.sprint?.name ?? change.newValue,
          }
        }
        return change
      })
      // Await to get activity IDs for undo support
      const result = await logBatchChanges(
        ticketId,
        user.id,
        resolvedChanges,
        activityGroupId ?? undefined,
        user,
      )
      activityIds = result.activityIds
    }

    // Log blocker status transitions when resolution changes on a blocking ticket
    const resolutionChanged =
      dbUpdateData.resolution !== undefined && dbUpdateData.resolution !== existingTicket.resolution
    if (resolutionChanged) {
      const ticketKey = `${ticket.project.key}-${ticket.number}`
      // Find tickets that this ticket blocks (outward "blocks" links)
      const blocksLinks = await db.ticketLink.findMany({
        where: { fromTicketId: ticketId, linkType: 'blocks' },
        select: {
          toTicketId: true,
          toTicket: { select: { id: true } },
        },
      })
      // Also find tickets where this ticket is the blocker via inward "is_blocked_by" links
      const isBlockedByLinks = await db.ticketLink.findMany({
        where: { toTicketId: ticketId, linkType: 'is_blocked_by' },
        select: {
          fromTicketId: true,
          fromTicket: { select: { id: true } },
        },
      })

      // Collect all blocked ticket IDs
      const blockedTicketIds = [
        ...blocksLinks.map((l) => l.toTicketId),
        ...isBlockedByLinks.map((l) => l.fromTicketId),
      ]

      if (blockedTicketIds.length > 0) {
        const newResolution = dbUpdateData.resolution as string | null

        if (newResolution && !existingTicket.resolution) {
          // Blocker resolved
          for (const blockedId of blockedTicketIds) {
            logTicketActivity(blockedId, user.id, 'blocker_resolved', {
              agent: user,
              field: 'blocker',
              newValue: JSON.stringify({
                ticketKey,
                ticketId,
                resolution: newResolution,
              }),
            })
          }

          // Check if this was the last active blocker for each blocked ticket
          for (const blockedId of blockedTicketIds) {
            // For "blocks" links TO the blocked ticket, the blocker is the fromTicket
            // For "is_blocked_by" links FROM the blocked ticket, the blocker is the toTicket
            const blockerLinksOutward = await db.ticketLink.findMany({
              where: { toTicketId: blockedId, linkType: 'blocks' },
              select: { fromTicketId: true },
            })
            const blockerLinksInward = await db.ticketLink.findMany({
              where: { fromTicketId: blockedId, linkType: 'is_blocked_by' },
              select: { toTicketId: true },
            })

            const allBlockerIds = [
              ...blockerLinksOutward.map((l) => l.fromTicketId),
              ...blockerLinksInward.map((l) => l.toTicketId),
            ]

            // Check if all blockers are now resolved
            if (allBlockerIds.length > 0) {
              const unresolvedBlockers = await db.ticket.count({
                where: {
                  id: { in: allBlockerIds },
                  resolution: null,
                },
              })
              if (unresolvedBlockers === 0) {
                logTicketActivity(blockedId, user.id, 'unblocked', {
                  agent: user,
                  field: 'blocker',
                })
              }
            }
          }
        } else if (!newResolution && existingTicket.resolution) {
          // Blocker reopened (resolution cleared)
          for (const blockedId of blockedTicketIds) {
            logTicketActivity(blockedId, user.id, 'blocker_reopened', {
              agent: user,
              field: 'blocker',
              newValue: JSON.stringify({ ticketKey, ticketId }),
            })
          }
        }
      }
    }

    // Emit real-time event for other clients
    const columnChanged = !!(
      dbUpdateData.columnId && dbUpdateData.columnId !== existingTicket.columnId
    )
    const sprintChanged =
      updateData.sprintId !== undefined && updateData.sprintId !== existingTicket.sprintId
    const tabId = request.headers.get('X-Tab-Id') || undefined

    projectEvents.emitTicketEvent({
      type: getTicketUpdateEventType(columnChanged, sprintChanged),
      projectId,
      ticketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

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
