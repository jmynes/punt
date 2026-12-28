/**
 * Files that POST /api/upload stored, looked up by the name it gave them.
 *
 * An attachment row points at such a file. The row is written from what the
 * server finds in its own storage, never from what a request says about a
 * file: a request only names the file, and the name is confined to the
 * uploads directory itself (no folders, no way out of it) before anything is
 * read.
 *
 * IMPORTANT: server-side only.
 */

import { dirname, extname, resolve } from 'node:path'
import type { Prisma } from '@/generated/prisma/client'
import { getUploadRoot, SERVED_MEDIA_TYPES, servedMediaType } from '@/lib/serve-upload'
import { getFileStorage } from '@/lib/upload-storage'

/** The address every stored upload is served under: `/uploads/<name>`. */
const UPLOAD_URL_PREFIX = '/uploads/'

/** What attachments of a type the server cannot name are recorded as. */
const UNKNOWN_MEDIA_TYPE = 'application/octet-stream'

/**
 * The names the upload route gives: letters, digits, `-` and `_`, then an
 * extension. Nothing that could be a path, a hidden file or a control character.
 */
const STORED_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/

export interface StoredUpload {
  /** The name the file is stored under */
  filename: string
  /** Where it is served: `/uploads/<filename>` */
  url: string
  /** Its size in bytes, as stored */
  size: number
  /**
   * The media type it is served as, which the upload route derived from its
   * content. Null for a file of a type the server only stores (`.bin`).
   */
  mediaType: string | null
}

/** The address a stored upload of this name is served under. */
export function storedUploadUrl(filename: string): string {
  return `${UPLOAD_URL_PREFIX}${filename}`
}

/**
 * Whether a string can be the name of a stored upload at all. Says nothing
 * about whether such a file exists.
 */
export function isStoredUploadName(name: unknown): name is string {
  return typeof name === 'string' && STORED_NAME.test(name)
}

/**
 * Find a file the upload route stored.
 *
 * @param filename the name POST /api/upload answered with. Anything else (a
 *        path, a file in a folder of the uploads directory, a link) finds nothing.
 * @returns what the storage holds under that name, or null
 */
export async function findStoredUpload(filename: unknown): Promise<StoredUpload | null> {
  if (!isStoredUploadName(filename)) return null

  // Belt and braces: the name must resolve to a file directly in the directory
  const root = resolve(getUploadRoot())
  if (dirname(resolve(root, filename)) !== root) return null

  const storage = getFileStorage()
  const stored = await storage.stat(storage.join(getUploadRoot(), filename))
  if (!stored) return null

  return {
    filename,
    url: storedUploadUrl(filename),
    size: stored.size,
    mediaType: servedMediaType(filename),
  }
}

/**
 * The name of the stored upload an address points at: `/uploads/<name>`.
 * Null for any other address (a row from an import may point elsewhere).
 */
export function storedUploadName(url: string): string | null {
  if (!url.startsWith(UPLOAD_URL_PREFIX)) return null
  const name = url.slice(UPLOAD_URL_PREFIX.length)
  return isStoredUploadName(name) ? name : null
}

/**
 * The media type to record for a stored upload.
 *
 * It is the type the file is served as. Only a file stored without one (an
 * extra type an administrator allowed, kept as `.bin` and always sent as a
 * download) takes the type the request declares, and only if that is such an
 * extra type: one that is allowed and is not a type the server names itself.
 *
 * @param declared the type the request names for the file, if any
 * @param allowedTypes every media type uploads currently accept
 */
export function attachmentMediaType(
  upload: StoredUpload,
  declared: string | undefined,
  allowedTypes: readonly string[],
): string {
  if (upload.mediaType) return upload.mediaType
  if (declared && allowedTypes.includes(declared) && !SERVED_MEDIA_TYPES.has(declared)) {
    return declared
  }
  return UNKNOWN_MEDIA_TYPE
}

/** Longest name an attachment is shown under, in characters. */
export const MAX_ATTACHMENT_NAME_LENGTH = 255

/**
 * Characters that have no place in a name on show: control characters, line
 * and paragraph separators, and the invisible marks that reorder or hide
 * text (a right-to-left override makes "gpj.exe" read as "exe.jpg").
 */
const UNPRINTABLE = /[\p{Cc}\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/gu

/**
 * The name an attachment is listed and downloaded under: the name the user
 * gave the file, as far as it can be shown, otherwise the stored name.
 *
 * This is display text and nothing else. It never locates a file (that is the
 * attachment's `url`, which the server derives from the stored name) and it
 * never decides a type (the stored file's own). What is kept of the request's
 * name:
 *   - the last part of a path (`photos/a.png` is `a.png`): no `/`, no backslash
 *   - no control or text-direction characters, no dots or spaces at either
 *     end, single spaces
 *   - at most `MAX_ATTACHMENT_NAME_LENGTH` characters, the extension kept
 *   - an extension that says what the file is served as. A name that claims
 *     another type gets the stored file's extension appended: a PNG sent as
 *     `invoice.pdf` is shown as `invoice.pdf.png`.
 *
 * @param requested the `originalName` of the request, if any
 */
export function attachmentDisplayName(upload: StoredUpload, requested: unknown): string {
  if (typeof requested !== 'string') return upload.filename

  let name = requested
    .normalize('NFC')
    .replace(UNPRINTABLE, '')
    // Only the file's own name, never where it came from
    .replace(/^.*[\\/]/, '')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (name === '') return upload.filename

  // The extension must mean what the file is served as
  const storedExtension = extname(upload.filename)
  const suffix = servedMediaType(name) === upload.mediaType ? '' : storedExtension

  // Shorten the part before the extension, by characters (not half of one)
  const extension = suffix === '' ? extname(name) : suffix
  const stem = [...(suffix === '' ? name.slice(0, name.length - extension.length) : name)]
  const room = Math.max(1, MAX_ATTACHMENT_NAME_LENGTH - [...extension].length)
  name = `${stem.slice(0, room).join('').trimEnd()}${extension}`

  return name
}

/**
 * Make the transaction the only one that is attaching to this ticket, or
 * attaching any of these stored files anywhere, until it ends.
 *
 * Two rules are checked and then written: a ticket holds a limited number of
 * attachments, and a stored file is attached once. Without the locks two
 * requests could both pass the check. Taken in one order by everyone, so two
 * transactions cannot block each other for good.
 *
 * @param filenames the stored names of the files (`storedUploadName`)
 */
export async function lockAttachmentChanges(
  tx: Prisma.TransactionClient,
  ticketId: string,
  filenames: string[],
): Promise<void> {
  const locks = [
    `attachments:ticket:${ticketId}`,
    ...new Set(filenames.map((filename) => `attachments:file:${filename}`)),
  ].sort()
  for (const lock of locks) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`
  }
}
