import { NextResponse } from 'next/server'
import { z } from 'zod'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAttachmentAdd } from '@/lib/attachment-permissions'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { attachmentRequestSchema, attachUploads, resolveUploads } from '@/lib/ticket-attachments'

// What a file to attach looks like, and how it is attached: shared with the
// creation of a ticket with files (src/lib/ticket-attachments.ts)
const addAttachmentsSchema = z.object({
  attachments: z.array(attachmentRequestSchema),
})

/**
 * GET /api/projects/[projectId]/tickets/[ticketId]/attachments
 * Get all attachments for a ticket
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

    await requireMembership(user.id, projectId)

    // Verify ticket exists and belongs to project
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, projectId },
      select: { id: true },
    })

    if (!ticket) {
      return notFoundError('Ticket')
    }

    const attachments = await db.attachment.findMany({
      where: { ticketId },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json(attachments)
  } catch (error) {
    return handleApiError(error, 'fetch attachments')
  }
}

/**
 * POST /api/projects/[projectId]/tickets/[ticketId]/attachments
 * Link uploaded files to a ticket
 *
 * Attaching is an edit of the ticket: it requires `tickets.manage_any`, or
 * `tickets.manage_own` for a ticket the user created, like PATCH on that
 * ticket and like its links (see src/lib/attachment-permissions.ts).
 *
 * Body: `{ attachments: [{ filename, originalName? }] }`, each `filename` the
 * one POST /api/upload answered with (the rest of that answer may be sent
 * along and is ignored). Only files in the upload storage can be attached: the
 * server looks the file up under that name, and records the size and type of
 * what it finds and the address it serves it at. Nothing about the file is
 * taken from the request.
 *
 * `originalName` is the name the user gave the file. It is stored, cleaned up
 * (`attachmentDisplayName`), as the attachment's `filename`: the name it is
 * listed and downloaded under. The file itself is found by `url` alone.
 *
 * A stored file is attached once: a file that is already an attachment, of
 * this or another ticket, is refused. All of the files are attached, or none.
 *
 * (Undoing the removal of an attachment does not come through here: see
 * POST .../attachments/restore.)
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string; ticketId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, ticketId } = await params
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

    // Attaching a file changes the ticket (own ticket or any ticket)
    await requireAttachmentAdd(user.id, projectId, ticket.creatorId)

    const body = await request.json()
    const parsed = addAttachmentsSchema.safeParse(body)

    if (!parsed.success) {
      return validationError(parsed)
    }

    // Every file must be one the server stored. What is recorded about it
    // comes from the storage.
    const uploads = await resolveUploads(parsed.data.attachments)
    if ('invalid' in uploads) {
      return badRequestError(uploads.invalid)
    }

    // All of the files, or none: checked and written under a lock
    const created = await db.$transaction((tx) => attachUploads(tx, ticketId, uploads, user.id))

    // Emit SSE event so other clients refresh the ticket
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitTicketEvent({
      type: 'ticket.updated',
      projectId,
      ticketId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(created, { status: 201 })
  } catch (error) {
    return handleApiError(error, 'add attachments')
  }
}
