/**
 * Attaching uploaded files to a ticket: the one implementation, used when
 * files are attached to an existing ticket (POST .../attachments) and when a
 * ticket is created with files (`createTicket` in `@/lib/ticket-create`).
 *
 * An attachment is a file the server stored (POST /api/upload). A request
 * names it by the name the upload answered with; everything recorded about it
 * (size, type, address) is read from the storage (`@/lib/stored-uploads`).
 *
 * Two steps, so that a ticket and its files can be written in one
 * transaction:
 *
 *   1. `resolveUploads` looks the files up, before the transaction;
 *   2. `attachUploads` writes the rows inside it, after checking under a lock
 *      that no file is attached twice and the ticket does not hold too many.
 *
 * IMPORTANT: server-side only.
 */

import { z } from 'zod'
import type { Attachment, Prisma } from '@/generated/prisma/client'
import { ApiError } from '@/lib/api-errors'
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
export const attachmentRequestSchema = z.object({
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
})

export type AttachmentRequest = z.infer<typeof attachmentRequestSchema>

/** A stored file that can be attached, with the type and the name it is recorded under. */
export type ResolvedUpload = StoredUpload & { mimeType: string; displayName: string }

/** The files of a request, found in the storage; `max` is the most a ticket may hold. */
export interface ResolvedUploads {
  files: ResolvedUpload[]
  maxAttachmentsPerTicket: number
}

const NOT_AN_UPLOAD = 'Attachments must be files uploaded to this server'

/**
 * Find the files a request names in the upload storage.
 *
 * @returns the files, or `invalid`: the message to refuse the request with
 *          (400) when one of them is not a stored upload or is listed twice
 */
export async function resolveUploads(
  requested: readonly AttachmentRequest[],
): Promise<ResolvedUploads | { invalid: string }> {
  // Get system settings for the allowed types and the max attachments limit
  const settings = await getSystemSettings()
  const allowedTypes = [
    ...settings.allowedImageTypes,
    ...settings.allowedVideoTypes,
    ...settings.allowedDocumentTypes,
  ]

  // A name listed twice, before anything is looked up: the answer must not
  // depend on whether a file of that name exists. (Only a name that could be
  // an upload's is repeated in the answer.)
  const named = new Set<string>()
  for (const { filename } of requested) {
    if (named.has(filename)) {
      return {
        invalid: isStoredUploadName(filename) ? `${filename} is listed twice` : NOT_AN_UPLOAD,
      }
    }
    named.add(filename)
  }

  // Every file must be one the server stored. What is recorded about it
  // comes from the storage.
  const files: ResolvedUpload[] = []
  for (const item of requested) {
    if (item.url !== undefined && item.url !== storedUploadUrl(item.filename)) {
      return { invalid: NOT_AN_UPLOAD }
    }
    const stored = await findStoredUpload(item.filename)
    if (!stored) {
      // Only a name that could be an upload's is repeated in the answer
      return {
        invalid: isStoredUploadName(item.filename)
          ? `${item.filename} is not an uploaded file`
          : NOT_AN_UPLOAD,
      }
    }
    // SVG is never an attachment (scripts); the upload route stores none
    if (stored.mediaType === 'image/svg+xml') {
      return { invalid: NOT_AN_UPLOAD }
    }
    files.push({
      ...stored,
      mimeType: attachmentMediaType(stored, item.mimeType, allowedTypes),
      displayName: attachmentDisplayName(stored, item.originalName),
    })
  }
  return { files, maxAttachmentsPerTicket: settings.maxAttachmentsPerTicket }
}

/**
 * Attach resolved files to a ticket, inside the caller's transaction: all of
 * them, or (by throwing) none, and nothing else of that transaction either.
 *
 * @throws ApiError (400) when a file is not one the uploader may attach to a
 *         ticket of this project (`claimUploadsToAttach`), is already an
 *         attachment, of this or another ticket, or the ticket would hold
 *         more than it may
 */
export async function attachUploads(
  tx: Prisma.TransactionClient,
  ticketId: string,
  { files, maxAttachmentsPerTicket }: ResolvedUploads,
  uploaderId: string,
): Promise<Attachment[]> {
  // One request at a time per ticket (the limit below) and per file (a
  // file is attached once)
  await lockAttachmentChanges(
    tx,
    ticketId,
    files.map((file) => file.filename),
  )

  // Only files of the ticket's project, or the uploader's own without a
  // project (which become that project's). First, so that nothing below
  // answers for a file the caller cannot see.
  const { projectId } = await tx.ticket.findUniqueOrThrow({
    where: { id: ticketId },
    select: { projectId: true },
  })
  await claimUploadsToAttach(
    tx,
    files.map((file) => file.filename),
    uploaderId,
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
  if (existingCount + files.length > maxAttachmentsPerTicket) {
    throw new ApiError(
      400,
      `Cannot add ${files.length} attachments. Ticket already has ${existingCount} of ${maxAttachmentsPerTicket} maximum attachments.`,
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
      uploaderId,
    })),
  })
}
