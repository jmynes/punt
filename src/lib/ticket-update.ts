/**
 * Updating a ticket on the server: the request schema, the rules and the
 * write, shared by everything that changes the fields of one ticket so all of
 * it applies exactly the same rules.
 *
 * - PATCH /api/projects/[projectId]/tickets/[ticketId]   the ticket API
 * - the chat assistant's update_ticket tool               names resolved to ids first
 * - POST /api/integrations/git-hook                       "fixes KEY-1", "wip KEY-1"
 *
 * What goes with a change of a ticket, and is therefore done here and nowhere
 * else: the references must fit the project (column, parent, assignee,
 * reporter, watchers, labels, sprint), resolution and status are coupled
 * (`resolveResolutionColumnCoupling`), a completed sprint takes no unresolved
 * ticket, positions are computed for the whole project (`placeTickets`), the
 * sprint history follows the sprint, the activity timeline gets its entries
 * (also on the tickets this one blocks) and the project's open boards are told.
 *
 * Creating tickets is in `@/lib/ticket-create`. Moving several tickets at once
 * (PATCH /tickets) changes columns only and applies the same coupling itself.
 *
 * IMPORTANT: This module imports from '@/lib/db' and should only be used in
 * server-side code.
 */

import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { takeBackActivity } from '@/lib/activity-undo'
import { isApiError } from '@/lib/api-errors'
import {
  type AgentContext,
  computeTicketChanges,
  createActivityGroupId,
  type FieldChange,
  logBatchChanges,
  logTicketActivity,
} from '@/lib/audit'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { loggableError } from '@/lib/loggable-error'
import { TICKET_SELECT_FULL } from '@/lib/prisma-selects'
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
import { lockProject, TICKET_ALLOCATION_TRANSACTION_OPTIONS } from '@/lib/ticket-number'
import type { TicketPlacement } from '@/lib/ticket-order'
import { placeTickets } from '@/lib/ticket-positions'
import type { ActivityUndoData, VerifiedUndoToken } from '@/lib/undo-token'
import { claimEmbeddedUploads } from '@/lib/upload-access'
import { type IssueType, type Priority, RESOLUTIONS } from '@/types'

export const updateTicketSchema = z.object({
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
})

type ParsedTicketUpdate = z.infer<typeof updateTicketSchema>

/**
 * A change to a ticket, as `updateTicketSchema` parsed it. A field that is
 * left out stays as it is. (The two dates are optional like the rest; the
 * schema's output type only says otherwise because they are transformed.)
 */
export type UpdateTicketData = Omit<ParsedTicketUpdate, 'startDate' | 'dueDate'> &
  Partial<Pick<ParsedTicketUpdate, 'startDate' | 'dueDate'>>

/**
 * What an update reads of the ticket before it writes: every field it can
 * change (to log what really changed), who created it (the caller's permission
 * check) and the related rows the activity timeline names.
 */
const TICKET_BEFORE_UPDATE_SELECT = {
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
} satisfies Prisma.TicketSelect

/** A ticket as `findTicketForUpdate` read it. */
export type TicketBeforeUpdate = Prisma.TicketGetPayload<{
  select: typeof TICKET_BEFORE_UPDATE_SELECT
}>

type UpdatedTicket = Prisma.TicketGetPayload<{ select: typeof TICKET_SELECT_FULL }>

/**
 * The ticket of a project as it is stored now, for `updateTicket`. Null when
 * the project has no such ticket.
 */
export async function findTicketForUpdate(
  projectId: string,
  ticketId: string,
): Promise<TicketBeforeUpdate | null> {
  // Check if ticket exists and belongs to project, get creator for permission check
  // Select all mutable fields for audit trail diffing
  return db.ticket.findFirst({
    where: { id: ticketId, projectId },
    select: TICKET_BEFORE_UPDATE_SELECT,
  })
}

/**
 * The user changing the ticket: the result of `requireAuth()`. `agentId` and
 * `agentName` are set when the request came through an agent's API key.
 */
export interface TicketEditor extends AgentContext {
  id: string
}

/** What `updateTicket` answers: the ticket as it is now, or why it was not changed. */
export type UpdateTicketOutcome =
  | {
      ticket: UpdatedTicket
      /** The activity entry of a single change (see `logBatchChanges`) */
      activityIds: string[]
      /** The group of the activity entries when several fields changed */
      activityGroupId: string | null
      /** The event the project's open boards were sent */
      eventType: ReturnType<typeof getTicketUpdateEventType>
      /**
       * The changes the activity entries record, for the activity undo token
       * the ticket route answers with (src/lib/activity-undo.ts)
       */
      changes: FieldChange[]
    }
  | { invalid: string }

/**
 * Change one ticket of a project, with everything that goes with it:
 *   - the checks of the references against the project, and the rules that
 *     depend on the change (answer 400 with `invalid`)
 *   - resolution and status coupled, `resolvedAt` from the server's clock
 *   - the ticket placed (column and rank), its watchers replaced, the sprint
 *     history tracked and the fields written, in one transaction
 *   - the entries of the activity timeline, on this ticket and on the tickets
 *     it blocks
 *   - the `ticket.moved` / `ticket.sprint_changed` / `ticket.updated` event
 *     for the project's open boards
 *
 * The one place a ticket's fields are changed, for the ticket route, the chat
 * tool, the git hook and the GitHub webhook alike, so none of them can skip a
 * step another takes. The caller reads the ticket with `findTicketForUpdate`
 * and checks the right to edit it first (`requireTicketPermission`).
 *
 * @param user who changes the ticket, or null when no user of this
 *   application does (a push that GitHub delivers): the activity entries then
 *   have no author and the timeline shows them as "System"
 *
 * Position: the ticket moves when the column changes or when one of `order`
 * (its rank in the project), `beforeTicketId` or `afterTicketId` (a ticket of
 * the project to land directly above or below) is given. A column change
 * without a position puts it at the bottom of the new column. The tickets it
 * passes are renumbered in the same transaction, so no two tickets of a
 * column ever share a position; the answer carries the ticket's final `order`.
 *
 * @param existingTicket the ticket as `findTicketForUpdate` just read it
 * @param options.tabId the browser tab that made the request (`X-Tab-Id`); it
 *   already shows the change and skips the event. Leave it out when no tab
 *   changed the ticket itself.
 * @param options.activityUndoTokens undo: the verified activity tokens of the
 *   change this request takes back (`verifyActivityUndoTokens`). In the
 *   transaction they are claimed and, if the request really reverts that
 *   change, its activity entries are deleted and none are written for the
 *   reversal (`takeBackActivity`). Only the ticket route passes them: they
 *   are the signed-in user's own, checked against that user. No other caller
 *   may (the chat tool, the git hook and the webhook have no undo).
 */
export async function updateTicket(
  user: TicketEditor | null,
  projectId: string,
  existingTicket: TicketBeforeUpdate,
  data: UpdateTicketData,
  options: { tabId?: string; activityUndoTokens?: VerifiedUndoToken<ActivityUndoData>[] } = {},
): Promise<UpdateTicketOutcome> {
  const ticketId = existingTicket.id
  // Who the activity entries and the event name; nobody for a webhook
  const userId = user?.id ?? null

  const {
    labelIds,
    watcherIds,
    reporterId,
    order: requestedOrder,
    beforeTicketId,
    afterTicketId,
    ...updateData
  } = data

  // A neighbour must be another ticket of this project. Checked before
  // anything is written; the placement checks again under the project lock.
  if (beforeTicketId !== undefined && afterTicketId !== undefined) {
    return { invalid: 'Give only one of beforeTicketId and afterTicketId' }
  }
  const neighbourId = beforeTicketId ?? afterTicketId
  if (neighbourId !== undefined) {
    if (neighbourId === ticketId) {
      return { invalid: 'A ticket cannot be placed next to itself' }
    }
    const neighbour = await db.ticket.findFirst({
      where: { id: neighbourId, projectId },
      select: { id: true },
    })
    if (!neighbour) {
      return { invalid: 'Neighbour ticket not found or does not belong to project' }
    }
  }

  // If changing column, verify new column belongs to project
  if (updateData.columnId && updateData.columnId !== existingTicket.columnId) {
    const column = await validateColumnInProject(updateData.columnId, projectId)
    if (!column) {
      return { invalid: 'Column not found or does not belong to project' }
    }
  }

  // Validate parentId: prevent self-referencing and circular parent chains
  if (updateData.parentId !== undefined && updateData.parentId !== null) {
    const parentError = await validateParentForUpdate(updateData.parentId, projectId, ticketId)
    if (parentError) {
      return { invalid: parentError }
    }
  }

  // Prevent changing type to subtask if ticket has children
  if (updateData.type === 'subtask' && existingTicket.type !== 'subtask') {
    const childCount = await db.ticket.count({
      where: { parentId: ticketId },
    })
    if (childCount > 0) {
      return { invalid: 'Cannot make a ticket with subtasks into a subtask' }
    }
  }

  // Validate assigneeId is a project member (if provided and not null)
  if (updateData.assigneeId !== undefined && updateData.assigneeId !== null) {
    const membership = await validateProjectMembership(updateData.assigneeId, projectId)
    if (!membership) {
      return { invalid: 'Assignee must be a project member' }
    }
  }

  // Validate reporterId is a project member (if provided and not null)
  if (reporterId !== undefined && reporterId !== null) {
    const membership = await validateProjectMembership(reporterId, projectId)
    if (!membership) {
      return { invalid: 'Reporter must be a project member' }
    }
  }

  // Validate all watcherIds are project members (if provided)
  if (watcherIds !== undefined && watcherIds.length > 0) {
    const invalidWatchers = await validateMemberships(watcherIds, projectId)
    if (invalidWatchers.length > 0) {
      return { invalid: 'All watchers must be project members' }
    }
  }

  // Validate all labelIds belong to this project (if provided)
  if (labelIds !== undefined && labelIds.length > 0) {
    const invalidLabels = await validateLabelsInProject(labelIds, projectId)
    if (invalidLabels.length > 0) {
      return { invalid: 'Label not found or does not belong to project' }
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
      return { invalid: 'Sprint not found or does not belong to project' }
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
      return { invalid: sprintError }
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
      return {
        invalid:
          'Cannot clear the resolution of a ticket in a completed sprint. ' +
          'Remove the ticket from the completed sprint first, or set a different resolution.',
      }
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
        options.activityUndoTokens ?? [],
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

      // A file the editor uploaded without a project and embeds in the description becomes this project's
      if (user) await claimEmbeddedUploads(tx, data.description, user.id, projectId)

      return tx.ticket.update({
        where: { id: ticketId },
        data: dbUpdateData,
        select: TICKET_SELECT_FULL,
      })
    }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)
    .catch((dbError) => {
      if (!isApiError(dbError)) {
        // The names of the fields only: their values are the users' text
        console.error('Ticket update failed in the database:', {
          fields: Object.keys(dbUpdateData),
          error: loggableError(dbError),
        })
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
      userId,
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
          logTicketActivity(blockedId, userId, 'blocker_resolved', {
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
              logTicketActivity(blockedId, userId, 'unblocked', {
                agent: user,
                field: 'blocker',
              })
            }
          }
        }
      } else if (!newResolution && existingTicket.resolution) {
        // Blocker reopened (resolution cleared)
        for (const blockedId of blockedTicketIds) {
          logTicketActivity(blockedId, userId, 'blocker_reopened', {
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
  const eventType = getTicketUpdateEventType(columnChanged, sprintChanged)

  projectEvents.emitTicketEvent({
    type: eventType,
    projectId,
    ticketId,
    userId: userId ?? undefined,
    tabId: options.tabId,
    timestamp: Date.now(),
  })

  return { ticket, activityIds, activityGroupId, eventType, changes }
}

/**
 * Change the status of a ticket the way PATCH tickets/[ticketId] does for
 * `{ columnId }`: to the bottom of the column, with the resolution that goes
 * with it (set to "Done" in a Done column, cleared outside one), an activity
 * entry and the `ticket.moved` event. What a commit message asks for ("fixes
 * KEY-1", "wip KEY-1"), from the git hook or the GitHub webhook. The caller
 * has checked that the change is allowed.
 *
 * @param user as for `updateTicket`
 * @returns why the ticket was not moved, or null when it was
 */
export async function moveTicketToStatus(
  user: TicketEditor | null,
  projectId: string,
  ticketId: string,
  columnId: string,
): Promise<string | null> {
  const existing = await findTicketForUpdate(projectId, ticketId)
  if (!existing) return 'Ticket no longer exists'
  const updated = await updateTicket(user, projectId, existing, { columnId })
  return 'invalid' in updated ? updated.invalid : null
}
