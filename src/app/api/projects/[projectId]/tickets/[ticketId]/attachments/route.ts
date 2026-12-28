import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiError } from '@/lib/api-errors'
import { badRequestError, handleApiError, notFoundError, validationError } from '@/lib/api-utils'
import { requireAttachmentAdd } from '@/lib/attachment-permissions'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import {
  attachmentDisplayName,
  attachmentMediaType,
  findStoredUpload,
  isStoredUploadName,
  lockAttachmentChanges,
  type StoredUpload,
  storedUploadUrl,
} from '@/lib/stored-uploads'
import { getSystemSettings } from '@/lib/system-settings'
import { claimUploadsToAttach } from '@/lib/upload-access'

/**
 * A file to attach: the name POST /api/upload stored it under. Clients send
 * back the whole entry the upload answered with (`originalName`, `size`, ...);
 * of that, only the name identifies the file. Its size and type are read from
 * the stored file, and its address follows from the name. `originalName` is
 * kept as the name the attachment is shown under.
 */
const addAttachmentsSchema = z.object({
  attachments: z.array(
    z.object({
      filename: z.string().min(1),
      // What the file is called where it is shown: the name the user chose
      // for it. Display text only (see attachmentDisplayName); it never says
      // which file this is.
      originalName: z.string().optional(),
      // If given, it must be the address of that file: `/uploads/<filename>`
      url: z.string().min(1).optional(),
      // Only consulted for a file the server stores without a type of its own
      // (see attachmentMediaType)
      mimeType: z.string().min(1).optional(),
    }),
  ),
})

const NOT_AN_UPLOAD = 'Attachments must be files uploaded to this server'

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

    // Get system settings for max attachments limit
    const settings = await getSystemSettings()
    const allowedTypes = [
      ...settings.allowedImageTypes,
      ...settings.allowedVideoTypes,
      ...settings.allowedDocumentTypes,
    ]

    // Every file must be one the server stored. What is recorded about it
    // comes from the storage.
    const files: Array<StoredUpload & { mimeType: string; displayName: string }> = []
    for (const requested of parsed.data.attachments) {
      if (requested.url !== undefined && requested.url !== storedUploadUrl(requested.filename)) {
        return badRequestError(NOT_AN_UPLOAD)
      }
      const stored = await findStoredUpload(requested.filename)
      if (!stored) {
        // Only a name that could be an upload's is repeated in the answer
        return badRequestError(
          isStoredUploadName(requested.filename)
            ? `${requested.filename} is not an uploaded file`
            : NOT_AN_UPLOAD,
        )
      }
      // SVG is never an attachment (scripts); the upload route stores none
      if (stored.mediaType === 'image/svg+xml') {
        return badRequestError(NOT_AN_UPLOAD)
      }
      if (files.some((file) => file.filename === stored.filename)) {
        return badRequestError(`${stored.filename} is listed twice`)
      }
      files.push({
        ...stored,
        mimeType: attachmentMediaType(stored, requested.mimeType, allowedTypes),
        displayName: attachmentDisplayName(stored, requested.originalName),
      })
    }

    const created = await db.$transaction(async (tx) => {
      // One request at a time per ticket (the limit below) and per file (a
      // file is attached once)
      await lockAttachmentChanges(
        tx,
        ticketId,
        files.map((file) => file.filename),
      )

      // Only files of this project, or the caller's own without a project
      // (which become this project's). First, so that nothing below answers
      // for a file the caller cannot see.
      await claimUploadsToAttach(
        tx,
        files.map((file) => file.filename),
        user.id,
        projectId,
      )

      const attached =
        files.length > 0
          ? await tx.attachment.findFirst({
              where: { url: { in: files.map((file) => file.url) } },
              select: { url: true },
            })
          : null
      if (attached) {
        const file = files.find((candidate) => candidate.url === attached.url)
        throw new ApiError(400, `${file?.filename ?? 'A file'} is already attached to a ticket`)
      }

      // Count existing attachments
      const existingCount = await tx.attachment.count({ where: { ticketId } })
      if (existingCount + files.length > settings.maxAttachmentsPerTicket) {
        throw new ApiError(
          400,
          `Cannot add ${files.length} attachments. Ticket already has ${existingCount} of ${settings.maxAttachmentsPerTicket} maximum attachments.`,
        )
      }

      // Create attachment records with uploader tracking
      return tx.attachment.createManyAndReturn({
        data: files.map((file) => ({
          ticketId,
          // The name it is shown under. Which file it is: `url`.
          filename: file.displayName,
          mimeType: file.mimeType,
          size: file.size,
          url: file.url,
          uploaderId: user.id,
        })),
      })
    })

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
