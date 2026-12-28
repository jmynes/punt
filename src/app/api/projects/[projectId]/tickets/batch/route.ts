import { NextResponse } from 'next/server'
import { handleApiError, validationError } from '@/lib/api-utils'
import { logTicketCreated } from '@/lib/audit'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { transformTicket } from '@/lib/prisma-selects'
import {
  batchCreateTicketsSchema,
  insertTickets,
  restoredTicketsById,
  type TicketCreateValidationContext,
  validateRestoreIdentities,
  validateTicketCreate,
} from '@/lib/ticket-create'
import { TicketRestoreConflictError, ticketAllocationTransactionOptions } from '@/lib/ticket-number'

/** How many "created" activity entries are written at the same time. */
const ACTIVITY_LOG_CONCURRENCY = 5

/**
 * POST /api/projects/[projectId]/tickets/batch - Create several tickets at once
 * Requires the same permission as creating one ticket.
 *
 * Used by paste, redo of a paste or create, and undo of a delete. The tickets
 * are created in one transaction: all of them, or none. They are numbered in
 * request order and returned in request order.
 *
 * A ticket with `restore: { id, number }` is a deleted ticket coming back: it
 * takes its own id and number again instead of a new one. If that number or id
 * is taken, the request is refused (409) rather than renumbering the ticket.
 *
 * Every ticket is checked by the rules of POST /tickets. When one fails, the
 * answer is that rule's message with `index`, the position of the ticket in
 * the request.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check ticket creation permission
    await requirePermission(user.id, projectId, PERMISSIONS.TICKETS_CREATE)

    const body = await request.json()
    const parsed = batchCreateTicketsSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const items = parsed.data.tickets

    const identityError = validateRestoreIdentities(items)
    if (identityError) {
      return NextResponse.json({ error: identityError }, { status: 400 })
    }

    // Every ticket must pass before any is created
    const context: TicketCreateValidationContext = {
      restoredInRequest: restoredTicketsById(items),
      cache: new Map(),
    }
    for (let index = 0; index < items.length; index++) {
      const invalid = await validateTicketCreate(items[index], projectId, context)
      if (invalid) {
        return NextResponse.json({ error: invalid, index }, { status: 400 })
      }
    }

    let tickets: Awaited<ReturnType<typeof insertTickets>>
    try {
      tickets = await db.$transaction(
        (tx) => insertTickets(tx, user, projectId, items),
        ticketAllocationTransactionOptions(items.length),
      )
    } catch (error) {
      if (error instanceof TicketRestoreConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 })
      }
      throw error
    }

    // Log each ticket's creation in the audit trail, a few at a time
    const activityIds = new Array<string | null>(tickets.length).fill(null)
    let nextToLog = 0
    await Promise.all(
      Array.from({ length: Math.min(ACTIVITY_LOG_CONCURRENCY, tickets.length) }, async () => {
        while (nextToLog < tickets.length) {
          const index = nextToLog++
          activityIds[index] = await logTicketCreated(tickets[index].id, user.id, user)
        }
      }),
    )

    // Emit real-time events for other clients, one per ticket as for single
    // creates. Include tabId from header so the originating tab can skip them
    const tabId = request.headers.get('X-Tab-Id') || undefined
    for (const ticket of tickets) {
      projectEvents.emitTicketEvent({
        type: 'ticket.created',
        projectId,
        ticketId: ticket.id,
        userId: user.id,
        tabId,
        timestamp: Date.now(),
      })
    }

    return NextResponse.json(
      {
        tickets: tickets.map((ticket, index) => {
          const activityId = activityIds[index]
          return {
            ...transformTicket(ticket),
            _activity: {
              activityIds: activityId ? [activityId] : [],
              groupId: null,
            },
          }
        }),
      },
      { status: 201 },
    )
  } catch (error) {
    return handleApiError(error, 'create tickets')
  }
}
