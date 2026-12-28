import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  badRequestError,
  handleApiError,
  notFoundError,
  uniqueConflictToNull,
  validationError,
} from '@/lib/api-utils'
import { logTicketActivity } from '@/lib/audit'
import {
  requireAuth,
  requireMembership,
  requireProjectByKey,
  requireTicketPermission,
} from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { equivalentLinkWhere, lockTicketPair } from '@/lib/ticket-link-pair'
import { INVERSE_LINK_TYPES, LINK_TYPE_LABELS, LINK_TYPES, type LinkType } from '@/types'

const updateLinkSchema = z.object({
  linkType: z.enum(LINK_TYPES),
})

/**
 * PATCH /api/projects/[projectId]/tickets/[ticketId]/links/[linkId]
 * Update the link type of an existing ticket link
 *
 * Requires the right to edit the ticket in the path, which must be one end of
 * the link: `tickets.manage_any`, or `tickets.manage_own` for a ticket the
 * user created. No permission on the ticket at the other end is needed.
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string; linkId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId, linkId } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true, creatorId: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    // Check ticket edit permission (own ticket or any ticket)
    await requireTicketPermission(user.id, projectId, ticket.creatorId, 'edit')

    const body = await request.json()
    const parsed = updateLinkSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    const { linkType: newLinkType } = parsed.data

    // Find the link (it could be either direction)
    const link = await db.ticketLink.findFirst({
      where: {
        id: linkId,
        OR: [{ fromTicketId: ticketId }, { toTicketId: ticketId }],
      },
      select: {
        id: true,
        linkType: true,
        fromTicketId: true,
        toTicketId: true,
        fromTicket: { select: { number: true, project: { select: { key: true } } } },
        toTicket: { select: { number: true, project: { select: { key: true } } } },
      },
    })

    if (!link) {
      return notFoundError('Ticket link')
    }

    const oldLinkType = link.linkType as LinkType

    // Determine the actual linkType to store based on direction
    // If the requesting ticket is the "from" ticket, store the new type directly
    // If the requesting ticket is the "to" ticket, store the inverse (since the DB stores from->to)
    const isFromTicket = link.fromTicketId === ticketId
    const dbLinkType = isFromTicket ? newLinkType : INVERSE_LINK_TYPES[newLinkType]

    // Update the link type, unless the pair already has that link: as another
    // row of the same direction (the unique key would refuse it) or as the
    // inverse stored from the other ticket (which no key sees). Checked under
    // the same lock on the pair as creating a link, and answered the same way.
    const updated = await uniqueConflictToNull(
      db.$transaction(async (tx) => {
        await lockTicketPair(tx, link.fromTicketId, link.toTicketId)

        const sameLink = await tx.ticketLink.findFirst({
          where: {
            id: { not: linkId },
            ...equivalentLinkWhere(link.fromTicketId, link.toTicketId, dbLinkType),
          },
          select: { id: true },
        })
        if (sameLink) return null

        return tx.ticketLink.update({
          where: { id: linkId },
          data: { linkType: dbLinkType },
          select: { id: true },
        })
      }),
    )

    if (!updated) {
      return badRequestError('This link already exists')
    }

    // Log activity
    const fromKey = `${link.fromTicket.project.key}-${link.fromTicket.number}`
    const toKey = `${link.toTicket.project.key}-${link.toTicket.number}`
    const oldLabel = LINK_TYPE_LABELS[oldLinkType].toLowerCase()
    const newLabel = LINK_TYPE_LABELS[dbLinkType].toLowerCase()
    const oldInverseLabel = LINK_TYPE_LABELS[INVERSE_LINK_TYPES[oldLinkType]].toLowerCase()
    const newInverseLabel = LINK_TYPE_LABELS[INVERSE_LINK_TYPES[dbLinkType]].toLowerCase()

    logTicketActivity(link.fromTicketId, user.id, 'updated', {
      agent: user,
      field: 'link',
      oldValue: JSON.stringify({ ticketKey: toKey, ticketId: link.toTicketId, linkType: oldLabel }),
      newValue: JSON.stringify({ ticketKey: toKey, ticketId: link.toTicketId, linkType: newLabel }),
    })
    logTicketActivity(link.toTicketId, user.id, 'updated', {
      agent: user,
      field: 'link',
      oldValue: JSON.stringify({
        ticketKey: fromKey,
        ticketId: link.fromTicketId,
        linkType: oldInverseLabel,
      }),
      newValue: JSON.stringify({
        ticketKey: fromKey,
        ticketId: link.fromTicketId,
        linkType: newInverseLabel,
      }),
    })

    // Emit SSE events for both tickets
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId: link.fromTicketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId: link.toTicketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'update ticket link')
  }
}

/**
 * DELETE /api/projects/[projectId]/tickets/[ticketId]/links/[linkId]
 * Delete a ticket link
 *
 * Requires the right to edit the ticket in the path, which must be one end of
 * the link: `tickets.manage_any`, or `tickets.manage_own` for a ticket the
 * user created. No permission on the ticket at the other end is needed.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string; linkId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId, linkId } = await params
    const projectId = await requireProjectByKey(projectKey)

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true, creatorId: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    // Check ticket edit permission (own ticket or any ticket)
    await requireTicketPermission(user.id, projectId, ticket.creatorId, 'edit')

    // Find the link (it could be either direction)
    const link = await db.ticketLink.findFirst({
      where: {
        id: linkId,
        OR: [{ fromTicketId: ticketId }, { toTicketId: ticketId }],
      },
      select: {
        id: true,
        linkType: true,
        fromTicketId: true,
        toTicketId: true,
        fromTicket: { select: { number: true, project: { select: { key: true } } } },
        toTicket: { select: { number: true, project: { select: { key: true } } } },
      },
    })

    if (!link) {
      return notFoundError('Ticket link')
    }

    // Capture link info before deletion for activity logging
    const linkType = link.linkType as LinkType
    const fromKey = `${link.fromTicket.project.key}-${link.fromTicket.number}`
    const toKey = `${link.toTicket.project.key}-${link.toTicket.number}`
    const linkLabel = LINK_TYPE_LABELS[linkType].toLowerCase()
    const inverseLinkLabel = LINK_TYPE_LABELS[INVERSE_LINK_TYPES[linkType]].toLowerCase()

    // Delete the link
    await db.ticketLink.delete({
      where: { id: linkId },
    })

    // Log activity on both tickets (fire-and-forget)
    // On fromTicket: "Link to <toKey> (<linkType>) removed"
    logTicketActivity(link.fromTicketId, user.id, 'unlinked', {
      agent: user,
      field: 'link',
      oldValue: JSON.stringify({
        ticketKey: toKey,
        ticketId: link.toTicketId,
        linkType: linkLabel,
      }),
    })
    // On toTicket: "Link to <fromKey> (<inverseLinkType>) removed"
    logTicketActivity(link.toTicketId, user.id, 'unlinked', {
      agent: user,
      field: 'link',
      oldValue: JSON.stringify({
        ticketKey: fromKey,
        ticketId: link.fromTicketId,
        linkType: inverseLinkLabel,
      }),
    })

    // Emit SSE events for both tickets
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId: link.fromTicketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId: link.toTicketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'delete ticket link')
  }
}
