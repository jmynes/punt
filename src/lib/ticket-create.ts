/**
 * Creating tickets on the server: the request schema, the validation rules
 * and the insert, shared by the two endpoints that create tickets so both
 * apply exactly the same rules.
 *
 * - POST /api/projects/[projectId]/tickets        one ticket
 * - POST /api/projects/[projectId]/tickets/batch  several, all or nothing
 *
 * IMPORTANT: This module imports from '@/lib/db' (through the validators) and
 * should only be used in server-side code.
 */

import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { TICKET_SELECT_FULL } from '@/lib/prisma-selects'
import {
  validateColumnInProject,
  validateLabelsInProject,
  validateMemberships,
  validateParentForCreate,
  validateProjectMembership,
  validateSprintInProject,
  validateSprintNotCompletedUnresolved,
} from '@/lib/ticket-mutations-server'
import { allocateTicketNumbers, claimTicketNumbers, nextTicketOrders } from '@/lib/ticket-number'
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
  // For undo/restore operations - preserve original resolved timestamp
  resolvedAt: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : undefined)),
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
  // For undo/restore operations - preserve original creation timestamp
  createdAt: z
    .string()
    .nullable()
    .optional()
    .transform((val) => (val ? new Date(val) : undefined)),
})

export type CreateTicketData = z.infer<typeof createTicketSchema>

/** Most tickets one batch request may create. */
export const MAX_TICKETS_PER_BATCH = 500

/**
 * Identity of a deleted ticket that is being brought back (undo of a delete,
 * redo of a create or paste). The ticket returns under the id and number it
 * had, so its key and everything that refers to it stay valid.
 */
const restoreIdentitySchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  number: z.number().int().min(1),
})

const batchTicketSchema = createTicketSchema.extend({
  restore: restoreIdentitySchema.optional(),
})

export const batchCreateTicketsSchema = z.object({
  tickets: z.array(batchTicketSchema).min(1).max(MAX_TICKETS_PER_BATCH),
})

export type BatchTicketData = z.infer<typeof batchTicketSchema>

/** The user creating the tickets: the result of `requireAuth()`. */
export interface TicketCreator {
  id: string
  agentId?: string | null
}

export interface TicketCreateValidationContext {
  /**
   * Tickets restored by the same request, by the id they are restored under.
   * A ticket may name one of them as its parent although it is not in the
   * database yet.
   */
  restoredInRequest?: Map<string, { type: string }>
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
    const restoredParent = context.restoredInRequest?.get(parentId)
    const parentError = restoredParent
      ? restoredParent.type === 'subtask'
        ? 'Subtasks cannot have subtasks'
        : null
      : await lookup(`parent:${parentId}`, () => validateParentForCreate(parentId, projectId))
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
 * Check the restore identities of a batch against each other: the same id or
 * number twice, or tickets that name each other as parent in a circle.
 *
 * @returns the message to answer with (400), or null when they are consistent
 */
export function validateRestoreIdentities(items: BatchTicketData[]): string | null {
  const ids = new Set<string>()
  const numbers = new Set<number>()
  for (const { restore } of items) {
    if (!restore) continue
    if (ids.has(restore.id) || numbers.has(restore.number)) {
      return 'The same ticket cannot be restored twice in one request'
    }
    ids.add(restore.id)
    numbers.add(restore.number)
  }
  if (insertOrder(items) === null) {
    return 'Tickets cannot be parents of each other'
  }
  return null
}

/**
 * The order to insert a batch in: request order, except that a ticket restored
 * by the same request is inserted before the tickets that name it as parent
 * (the parent row must exist first). Null when parents form a circle.
 */
function insertOrder(items: BatchTicketData[]): number[] | null {
  const indexByRestoredId = new Map<string, number>()
  items.forEach((item, index) => {
    if (item.restore) indexByRestoredId.set(item.restore.id, index)
  })

  const order: number[] = []
  const state = new Map<number, 'visiting' | 'done'>()
  const visit = (index: number): boolean => {
    const seen = state.get(index)
    if (seen === 'done') return true
    if (seen === 'visiting') return false
    state.set(index, 'visiting')
    const parentId = items[index].parentId
    const parentIndex = parentId ? indexByRestoredId.get(parentId) : undefined
    if (parentIndex !== undefined && !visit(parentIndex)) return false
    state.set(index, 'done')
    order.push(index)
    return true
  }
  for (let index = 0; index < items.length; index++) {
    if (!visit(index)) return null
  }
  return order
}

/** The restored tickets of a batch by id, for `validateTicketCreate`. */
export function restoredTicketsById(items: BatchTicketData[]): Map<string, { type: string }> {
  const restored = new Map<string, { type: string }>()
  for (const item of items) {
    if (item.restore) restored.set(item.restore.id, { type: item.type })
  }
  return restored
}

/**
 * Insert validated tickets into the project and return them in the order they
 * were given. Numbers are handed out in that order too; a ticket with a
 * `restore` identity takes its own number and id back instead.
 *
 * Runs inside the caller's transaction, so the tickets are created together or
 * not at all. This locks the project until the transaction ends: make it the
 * first write, and start the transaction with
 * `ticketAllocationTransactionOptions(items.length)`.
 *
 * @throws TicketRestoreConflictError when a ticket cannot take its number or id back
 */
export async function insertTickets(
  tx: Tx,
  user: TicketCreator,
  projectId: string,
  items: BatchTicketData[],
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

  // Numbers in the project and positions in the columns. This locks the
  // project so tickets created at the same moment do not get the same ones;
  // it runs right before the inserts to keep the lock short. Restored numbers
  // are checked before new ones are reserved, so a restore can only take a
  // number that was issued before this request.
  const claims = items.flatMap((item) => (item.restore ? [item.restore] : []))
  await claimTicketNumbers(tx, projectId, claims)
  let nextNumber = await allocateTicketNumbers(tx, projectId, items.length - claims.length)
  const nextOrders = await nextTicketOrders(
    tx,
    items.map((item) => item.columnId),
  )
  const numbers: number[] = []
  const orders: number[] = []
  for (const item of items) {
    numbers.push(item.restore ? item.restore.number : nextNumber++)
    const order = nextOrders.get(item.columnId) ?? 0
    orders.push(order)
    nextOrders.set(item.columnId, order + 1)
  }

  const order = insertOrder(items)
  if (!order) {
    throw new Error('Tickets cannot be parents of each other')
  }

  const created = new Array<CreatedTicket>(items.length)
  for (const index of order) {
    const { labelIds, watcherIds, reporterId, restore, ...ticketData } = items[index]

    // Determine creatorId: use reporterId if provided, otherwise default to authenticated user
    const creatorId = reporterId ?? user.id

    const newTicket = await tx.ticket.create({
      data: {
        ...ticketData,
        ...(restore ? { id: restore.id } : {}),
        number: numbers[index],
        order: orders[index],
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
        // Set resolvedAt: use provided value (for restore), or current time if resolution exists
        resolvedAt: ticketData.resolvedAt ?? (ticketData.resolution ? new Date() : undefined),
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

    created[index] = newTicket
  }

  return created
}
