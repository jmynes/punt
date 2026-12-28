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
  type TicketCreateNote,
  type TicketCreateValidationContext,
  validateTicketCreate,
  withoutFormerMembers,
} from '@/lib/ticket-create'
import { ticketAllocationTransactionOptions } from '@/lib/ticket-number'

/** How many "created" activity entries are written at the same time. */
const ACTIVITY_LOG_CONCURRENCY = 5

/**
 * POST /api/projects/[projectId]/tickets/batch - Create several tickets at once
 * Requires the same permission as creating one ticket.
 *
 * Used by paste. The tickets are created in one transaction: all of them, or
 * none. They are numbered in request order and returned in request order.
 *
 * Every ticket is new: the server chooses its id, number and timestamps. A
 * deleted ticket is brought back with POST /tickets/restore, which takes the
 * undo token of the delete; a ticket that names an id or number to come back
 * under (`restore`) is refused here.
 *
 * Every ticket is checked by the rules of POST /tickets. When one fails, the
 * answer is that rule's message with `index`, the position of the ticket in
 * the request.
 *
 * One rule can be relaxed. With `dropFormerMembers: true` in the body, a
 * ticket whose assignee or watcher is not a member of the project is created
 * without that person instead of failing the request, and the answer says so
 * in `notes`: `[{ ticketId, key, notes: ['without its assignee (...)'] }]`.
 * Paste sends it: the copied ticket's people may have left since it was copied.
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

    // An earlier version restored deleted tickets here, under an id and number
    // the client named. Refuse that outright rather than create a new ticket
    // from it, so a page that still runs the old code fails visibly.
    const claimsIdentity = Array.isArray(body?.tickets)
      ? body.tickets.findIndex(
          (ticket: unknown) => typeof ticket === 'object' && ticket !== null && 'restore' in ticket,
        )
      : -1
    if (claimsIdentity !== -1) {
      return NextResponse.json(
        {
          error:
            'Deleted tickets cannot be restored through this endpoint. Reload the page and try again.',
          index: claimsIdentity,
        },
        { status: 400 },
      )
    }

    const parsed = batchCreateTicketsSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    // Paste asks for a copy to be made without people who have left the
    // project; any other request is refused if it names one
    const { items, notes: lost } = parsed.data.dropFormerMembers
      ? await withoutFormerMembers(parsed.data.tickets, projectId)
      : { items: parsed.data.tickets, notes: parsed.data.tickets.map((): string[] => []) }

    // Every ticket must pass before any is created
    const context: TicketCreateValidationContext = { cache: new Map() }
    for (let index = 0; index < items.length; index++) {
      const invalid = await validateTicketCreate(items[index], projectId, context)
      if (invalid) {
        return NextResponse.json({ error: invalid, index }, { status: 400 })
      }
    }

    const tickets = await db.$transaction(
      (tx) => insertTickets(tx, user, projectId, items),
      ticketAllocationTransactionOptions(items.length),
    )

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

    // What each ticket was created without (only with `dropFormerMembers`)
    const notes: TicketCreateNote[] = []
    if (lost.some((phrases) => phrases.length > 0)) {
      const project = await db.project.findUnique({
        where: { id: projectId },
        select: { key: true },
      })
      tickets.forEach((ticket, index) => {
        if (lost[index].length === 0) return
        notes.push({
          ticketId: ticket.id,
          key: `${project?.key ?? projectKey}-${ticket.number}`,
          notes: lost[index],
        })
      })
    }

    return NextResponse.json(
      {
        notes,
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
