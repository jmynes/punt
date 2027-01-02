/**
 * Creating tickets on the server: the request schema, the validation rules
 * and the insert, shared by everything that creates tickets so all of it
 * applies exactly the same rules.
 *
 * - POST /api/projects/[projectId]/tickets        one ticket (`createTicket`)
 * - the chat assistant's create_ticket tool        one ticket (`createTicket`)
 * - POST /api/projects/[projectId]/tickets/batch  several, all or nothing
 *
 * These endpoints only ever create new tickets: the server chooses the id, the
 * number and the timestamps. Bringing a deleted ticket back is a different
 * operation with its own endpoint (POST /tickets/restore, `@/lib/ticket-snapshot`).
 *
 * IMPORTANT: This module imports from '@/lib/db' (through the validators) and
 * should only be used in server-side code.
 */

import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { requireAttachmentAdd } from '@/lib/attachment-permissions'
import { type AgentContext, logTicketCreated } from '@/lib/audit'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { TICKET_SELECT_FULL } from '@/lib/prisma-selects'
import {
  type AttachmentRequest,
  attachmentRequestSchema,
  attachUploads,
  resolveUploads,
} from '@/lib/ticket-attachments'
import {
  validateColumnInProject,
  validateLabelsInProject,
  validateMemberships,
  validateParentForCreate,
  validateProjectMembership,
  validateSprintInProject,
  validateSprintNotCompletedUnresolved,
} from '@/lib/ticket-mutations-server'
import {
  allocateTicketNumbers,
  nextTicketOrder,
  TICKET_ALLOCATION_TRANSACTION_OPTIONS,
} from '@/lib/ticket-number'
import { claimEmbeddedUploads, keepUploads } from '@/lib/upload-access'
import { extractUploadPaths } from '@/lib/upload-paths'
import { type IssueType, type Priority, RESOLUTIONS } from '@/types'

type Tx = Prisma.TransactionClient

type CreatedTicket = Prisma.TicketGetPayload<{ select: typeof TICKET_SELECT_FULL }>

export const createTicketSchema = z.object({
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  type: z.enum(['epic', 'story', 'task', 'bug', 'subtask']).default('task'),
  priority: z.enum(['lowest', 'low', 'medium', 'high', 'highest', 'critical']).default('medium'),
  columnId: z.string().min(1),
  assigneeId: z.string().nullable().optional(),
  reporterId: z.string().nullable().optional(),
  sprintId: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  storyPoints: z.number().nullable().optional(),
  estimate: z.string().nullable().optional(),
  resolution: z.enum(RESOLUTIONS).nullable().optional(),
  startDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : null)),
  dueDate: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : null)),
  environment: z.string().nullable().optional(),
  affectedVersion: z.string().nullable().optional(),
  fixVersion: z.string().nullable().optional(),
  labelIds: z.array(z.string()).optional().default([]),
  watcherIds: z.array(z.string()).optional().default([]),
})

export type CreateTicketData = z.infer<typeof createTicketSchema>

/**
 * One ticket with the files chosen for it (POST /tickets, the create dialog).
 * `attachments` names files that POST /api/upload stored; they are attached
 * in the transaction that creates the ticket (`createTicket`).
 */
export const createTicketWithFilesSchema = createTicketSchema.extend({
  attachments: z.array(attachmentRequestSchema).optional().default([]),
})

/** Most tickets one batch request may create. */
export const MAX_TICKETS_PER_BATCH = 500

/**
 * A ticket of a batch cannot bring files (only `createTicket` attaches them):
 * one that names some is refused, not created without them.
 */
const batchTicketSchema = createTicketSchema
  .extend({
    attachments: z
      .array(z.unknown())
      .max(0, 'Tickets created in a batch cannot bring files: attach them afterwards')
      .optional(),
  })
  .transform(({ attachments: _none, ...ticket }) => ticket)

export const batchCreateTicketsSchema = z.object({
  tickets: z.array(batchTicketSchema).min(1).max(MAX_TICKETS_PER_BATCH),
  /**
   * Create the tickets without an assignee or watchers who are not members of
   * the project, instead of refusing the request (see `withoutFormerMembers`).
   */
  dropFormerMembers: z.boolean().optional().default(false),
})

/** What one created ticket was created without, as phrases: `without its assignee (...)`. */
export interface TicketCreateNote {
  ticketId: string
  /** The ticket's key, e.g. PUNT-12 */
  key: string
  notes: string[]
}

const FORMER_MEMBER = 'no longer a member of the project'

/**
 * Take people who are not members of the project off tickets that are about
 * to be created.
 *
 * A copy of a ticket names the people of the original. One of them may have
 * left the project since the ticket was copied (or since the page loaded), and
 * a ticket cannot be assigned to or watched by someone outside the project.
 * Paste asks for the copy to be made without them rather than not at all.
 *
 * Only the assignee and the watchers are dropped. Everything else is still
 * checked by `validateTicketCreate`, and so is a request that does not ask
 * for this.
 *
 * @returns the tickets to create and, for each, what it lost (as phrases)
 */
export async function withoutFormerMembers(
  items: CreateTicketData[],
  projectId: string,
): Promise<{ items: CreateTicketData[]; notes: string[][] }> {
  const people = new Set<string>()
  for (const item of items) {
    if (item.assigneeId) people.add(item.assigneeId)
    for (const watcherId of item.watcherIds) people.add(watcherId)
  }
  const outside = new Set(await validateMemberships([...people], projectId))
  if (outside.size === 0) return { items, notes: items.map(() => []) }

  const notes: string[][] = []
  const kept = items.map((item) => {
    const lost: string[] = []
    const withoutAssignee = item.assigneeId != null && outside.has(item.assigneeId)
    if (withoutAssignee) lost.push(`without its assignee (${FORMER_MEMBER})`)
    const watcherIds = item.watcherIds.filter((watcherId) => !outside.has(watcherId))
    const watchersLost = item.watcherIds.length - watcherIds.length
    if (watchersLost === 1) lost.push(`without 1 watcher (${FORMER_MEMBER})`)
    if (watchersLost > 1) {
      lost.push(`without ${watchersLost} watchers (no longer members of the project)`)
    }
    notes.push(lost)
    return lost.length === 0
      ? item
      : { ...item, assigneeId: withoutAssignee ? null : item.assigneeId, watcherIds }
  })
  return { items: kept, notes }
}

/**
 * The user creating the tickets: the result of `requireAuth()`. `agentId` and
 * `agentName` are set when the request came through an agent's API key.
 */
export interface TicketCreator extends AgentContext {
  id: string
}

export interface TicketCreateValidationContext {
  /** Lookups already made while validating the same request */
  cache?: Map<string, Promise<unknown>>
}

/**
 * Check a ticket that is about to be created against the project: its column,
 * reporter, parent, assignee, watchers, labels and sprint.
 *
 * @returns the message to answer with (400), or null when the ticket is valid
 */
export async function validateTicketCreate(
  data: Pick<
    CreateTicketData,
    | 'columnId'
    | 'reporterId'
    | 'parentId'
    | 'assigneeId'
    | 'watcherIds'
    | 'labelIds'
    | 'sprintId'
    | 'resolution'
  >,
  projectId: string,
  context: TicketCreateValidationContext = {},
): Promise<string | null> {
  // A batch repeats the same column, people and sprint many times over
  const lookup = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!context.cache) return load()
    const cached = context.cache.get(key)
    if (cached) return cached as Promise<T>
    const pending = load()
    context.cache.set(key, pending)
    return pending
  }
  const isMember = (userId: string) =>
    lookup(`member:${userId}`, () => validateProjectMembership(userId, projectId))

  // Verify column belongs to project
  const column = await lookup(`column:${data.columnId}`, () =>
    validateColumnInProject(data.columnId, projectId),
  )
  if (!column) {
    return 'Column not found or does not belong to project'
  }

  // Validate reporterId is a project member (if provided)
  if (data.reporterId) {
    const membership = await isMember(data.reporterId)
    if (!membership) {
      return 'Reporter must be a project member'
    }
  }

  // Validate parentId: prevent subtasks from having subtasks (max 1 level deep)
  if (data.parentId) {
    const parentId = data.parentId
    const parentError = await lookup(`parent:${parentId}`, () =>
      validateParentForCreate(parentId, projectId),
    )
    if (parentError) {
      return parentError
    }
  }

  // Validate assigneeId is a project member (if provided)
  if (data.assigneeId) {
    const membership = await isMember(data.assigneeId)
    if (!membership) {
      return 'Assignee must be a project member'
    }
  }

  // Validate all watcherIds are project members (if provided)
  if (data.watcherIds.length > 0) {
    const watcherIds = data.watcherIds
    const invalidWatchers = await lookup(`watchers:${[...watcherIds].sort().join(',')}`, () =>
      validateMemberships(watcherIds, projectId),
    )
    if (invalidWatchers.length > 0) {
      return 'All watchers must be project members'
    }
  }

  // Validate all labelIds belong to this project (if provided)
  if (data.labelIds.length > 0) {
    const labelIds = data.labelIds
    const invalidLabels = await lookup(`labels:${[...labelIds].sort().join(',')}`, () =>
      validateLabelsInProject(labelIds, projectId),
    )
    if (invalidLabels.length > 0) {
      return 'Label not found or does not belong to project'
    }
  }

  // Validate sprintId belongs to this project (if provided)
  if (data.sprintId) {
    const sprintId = data.sprintId
    const sprint = await lookup(`sprintInProject:${sprintId}`, () =>
      validateSprintInProject(sprintId, projectId),
    )
    if (!sprint) {
      return 'Sprint not found or does not belong to project'
    }
  }

  // Validate: prevent assigning unresolved tickets to completed sprints
  if (data.sprintId) {
    const sprintId = data.sprintId
    const resolution = data.resolution ?? null
    const sprintError = await lookup(`sprint:${sprintId}:${resolution ?? ''}`, () =>
      validateSprintNotCompletedUnresolved(sprintId, projectId, resolution),
    )
    if (sprintError) {
      return sprintError
    }
  }

  return null
}

/**
 * Insert validated tickets into the project and return them in the order they
 * were given. Numbers are handed out in that order too.
 *
 * Runs inside the caller's transaction, so the tickets are created together or
 * not at all. This locks the project until the transaction ends: make it the
 * first write, and start the transaction with
 * `ticketAllocationTransactionOptions(items.length)`.
 */
export async function insertTickets(
  tx: Tx,
  user: TicketCreator,
  projectId: string,
  items: CreateTicketData[],
): Promise<CreatedTicket[]> {
  // Look up agent info for snapshot fields if this is an MCP request
  let agentSnapshot: { name: string; ownerName: string } | null = null
  if (user.agentId) {
    const agent = await tx.agent.findUnique({
      where: { id: user.agentId },
      select: { name: true, owner: { select: { name: true } } },
    })
    if (agent) {
      agentSnapshot = {
        name: agent.name,
        ownerName: agent.owner.name ?? 'Unknown',
      }
    }
  }

  // Numbers and ranks in the project. This locks the
  // project so tickets created at the same moment do not get the same ones;
  // it runs right before the inserts to keep the lock short.
  let nextNumber = await allocateTicketNumbers(tx, projectId, items.length)
  // Ranks are per project (see src/lib/ticket-order.ts): the tickets go to the
  // bottom of their columns, in request order
  let nextOrder = await nextTicketOrder(tx, projectId)

  // Files the descriptions embed (a pasted ticket repeats the ones of the
  // original) are in use again
  await keepUploads(
    tx,
    items.flatMap((item) => extractUploadPaths(item.description)),
  )

  const created: CreatedTicket[] = []
  for (const item of items) {
    const { labelIds, watcherIds, reporterId, ...ticketData } = item
    const order = nextOrder++

    // Determine creatorId: use reporterId if provided, otherwise default to authenticated user
    const creatorId = reporterId ?? user.id

    const newTicket = await tx.ticket.create({
      data: {
        ...ticketData,
        number: nextNumber++,
        order,
        projectId,
        creatorId,
        // Attribute to agent if this is an MCP request
        createdByAgentId: user.agentId ?? null,
        // Snapshot fields for historical record (persists even if agent is revoked)
        createdByAgentIdSnapshot: user.agentId ?? null, // Original agent ID, never cleared
        createdByAgentName: agentSnapshot?.name ?? null,
        createdByAgentOwnerName: agentSnapshot?.ownerName ?? null,
        type: ticketData.type as IssueType,
        priority: ticketData.priority as Priority,
        // A ticket created with a resolution is resolved now
        resolvedAt: ticketData.resolution ? new Date() : undefined,
        labels: labelIds.length > 0 ? { connect: labelIds.map((id) => ({ id })) } : undefined,
        watchers:
          watcherIds.length > 0
            ? {
                create: watcherIds.map((userId) => ({ userId })),
              }
            : undefined,
      },
      select: TICKET_SELECT_FULL,
    })

    // Create sprint history entry if ticket is assigned to a sprint
    if (newTicket.sprintId) {
      await tx.ticketSprintHistory.create({
        data: {
          ticketId: newTicket.id,
          sprintId: newTicket.sprintId,
          entryType: 'added',
        },
      })
    }

    created.push(newTicket)
  }

  return created
}

/** What `createTicket` answers: the new ticket, or why it was not created. */
export type CreateTicketOutcome =
  { ticket: CreatedTicket; activityId: string | null } | { invalid: string }

/**
 * Create one ticket in a project, with everything that goes with it:
 *   - the checks of `validateTicketCreate` (answer 400 with `invalid`)
 *   - the insert, with the next number and rank of the project
 *   - the files chosen for it (`attachments`), attached in the same
 *     transaction: the ticket is created with all of them or not at all
 *   - the "created" entry of the ticket's activity timeline
 *   - the `ticket.created` event for the project's open boards
 *
 * The one place a single ticket is created, for the ticket route and the chat
 * tool alike, so neither can skip a step the other takes. The caller checks
 * the `tickets.create` permission first (`requirePermission`).
 *
 * @param options.tabId the browser tab that made the request (`X-Tab-Id`); it
 *   already shows the ticket and skips the event. Leave it out when no tab
 *   created the ticket itself.
 */
export async function createTicket(
  user: TicketCreator,
  projectId: string,
  { attachments = [], ...data }: CreateTicketData & { attachments?: AttachmentRequest[] },
  options: { tabId?: string } = {},
): Promise<CreateTicketOutcome> {
  // Column, reporter, parent, assignee, watchers, labels and sprint must fit the project
  const invalid = await validateTicketCreate(data, projectId)
  if (invalid) return { invalid }

  // Attaching a file is an edit of the ticket it goes on (the user's own
  // unless a reporter was named): the same right POST .../attachments asks for
  if (attachments.length > 0) {
    await requireAttachmentAdd(user.id, projectId, data.reporterId ?? user.id)
  }

  // The files must be uploads the server stored
  const uploads = attachments.length > 0 ? await resolveUploads(attachments) : null
  if (uploads && 'invalid' in uploads) return { invalid: uploads.invalid }

  // Create the ticket with the next number in the project, and its files
  // with it: a file that cannot be attached (it is another ticket's by now,
  // or there are too many) leaves no ticket behind
  const ticket = await db.$transaction(async (tx) => {
    const [newTicket] = await insertTickets(tx, user, projectId, [data])
    // A file the creator uploaded without a project and embeds in the
    // description becomes this project's
    await claimEmbeddedUploads(tx, data.description, user.id, projectId)
    if (!uploads) return newTicket
    await attachUploads(tx, newTicket.id, uploads, user.id)
    return tx.ticket.findUniqueOrThrow({
      where: { id: newTicket.id },
      select: TICKET_SELECT_FULL,
    })
  }, TICKET_ALLOCATION_TRANSACTION_OPTIONS)

  // Log ticket creation in audit trail
  const activityId = await logTicketCreated(ticket.id, user.id, user)

  // Emit real-time event for other clients
  projectEvents.emitTicketEvent({
    type: 'ticket.created',
    projectId,
    ticketId: ticket.id,
    userId: user.id,
    tabId: options.tabId,
    timestamp: Date.now(),
  })

  return { ticket, activityId }
}
