/**
 * Serves files from the runtime uploads directory.
 *
 * `next start` only serves files that were in `public/` when the server
 * started, so anything uploaded afterwards (attachments, avatars, logos)
 * needs a request-time handler. See src/app/uploads/[...path]/route.ts.
 */

import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'

/**
 * Types that are safe to render in the browser. Anything else is sent as a
 * download so it can never be interpreted as a document on our origin.
 */
const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'video/ogg',
  '.mov': 'video/quicktime',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
}

// Upload filenames are unique (timestamp-based) and never rewritten, so a
// URL always maps to the same bytes. `private` keeps shared caches out of it.
const CACHE_CONTROL = 'private, max-age=31536000, immutable'

// A file only some users may read is revalidated on every use, so the access
// check runs each time (a 304 when nothing changed) and a browser never shows
// it from its cache to the next person who signs in on the same machine.
const CACHE_CONTROL_RESTRICTED = 'private, no-cache'

/**
 * Types shown in the browser: the app previews images, video and PDF. Every
 * other type (Office documents, text, CSV, anything unrecognised) is sent as
 * a download.
 */
const INLINE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.svg',
  '.mp4',
  '.webm',
  '.ogg',
  '.mov',
  '.pdf',
])

// Lets an SVG render (including inline styles) but blocks scripts and any
// network access if it is opened directly rather than through <img>.
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox"

/** Every media type an upload can be stored and served as (see `servedMediaType`). */
export const SERVED_MEDIA_TYPES: ReadonlySet<string> = new Set(
  Object.values(CONTENT_TYPES).map((contentType) => contentType.split(';')[0].trim()),
)

/**
 * The media type a stored upload is served as, without parameters: what its
 * extension says, since the upload route chose the extension from the content
 * it verified. Null for a file that is sent as a download (`.bin`, unknown).
 */
export function servedMediaType(filename: string): string | null {
  const contentType = CONTENT_TYPES[extname(filename).toLowerCase()]
  return contentType ? contentType.split(';')[0].trim() : null
}

/** The directory upload routes write into. */
export function getUploadRoot(): string {
  return join(process.cwd(), 'public', 'uploads')
}

function notFound(): Response {
  return new Response(null, { status: 404 })
}

function isSafeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    !segment.startsWith('.') &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  )
}

function isInside(directory: string, target: string): boolean {
  return target.startsWith(directory.endsWith(sep) ? directory : directory + sep)
}

type ByteRange = { start: number; end: number }

/**
 * Parses a single-range `Range` header.
 * Returns undefined when the header should be ignored (absent, malformed or
 * multi-range), and 'unsatisfiable' when it is valid but outside the file.
 */
function parseRange(header: string | null, size: number): ByteRange | 'unsatisfiable' | undefined {
  if (!header) return undefined
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return undefined
  const [, first, last] = match
  if (!first && !last) return undefined

  if (!first) {
    const suffixLength = Number(last)
    if (suffixLength === 0 || size === 0) return 'unsatisfiable'
    return { start: Math.max(0, size - suffixLength), end: size - 1 }
  }

  const start = Number(first)
  const end = last ? Number(last) : size - 1
  if (last && end < start) return undefined
  if (start >= size) return 'unsatisfiable'
  return { start, end: Math.min(end, size - 1) }
}

/**
 * Whether path segments could name a file below the uploads directory at
 * all: no empty, hidden or parent segment, no separator inside a segment.
 */
export function isSafeUploadPath(segments: readonly string[]): boolean {
  return segments.length > 0 && segments.every(isSafeSegment)
}

/** Whether an `If-None-Match` header names the current validator. */
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false
  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .some((candidate) => candidate === etag || candidate === '*')
}

export interface ServeUploadOptions {
  /**
   * The file is only for the caller (the route has checked that they may read
   * it): it is revalidated on every use instead of being cached for a year.
   */
  restricted?: boolean
}

/**
 * Builds a response for a file under `uploadRoot`.
 *
 * This only reads the file. Whether the caller may have it is decided before
 * (see src/app/api/uploads/[...path]/route.ts).
 *
 * @param request   Incoming GET or HEAD request (method, Range and If-None-Match are read)
 * @param segments  Decoded path segments after `/uploads/`
 * @param uploadRoot Absolute path of the uploads directory
 */
export async function serveUpload(
  request: Request,
  segments: string[],
  uploadRoot: string,
  options: ServeUploadOptions = {},
): Promise<Response> {
  if (!isSafeUploadPath(segments)) return notFound()

  const requestedPath = resolve(uploadRoot, ...segments)
  if (!isInside(resolve(uploadRoot), requestedPath)) return notFound()

  let filePath: string
  let size: number
  let etag: string
  try {
    // Resolve symlinks on both sides so a link cannot point out of the root.
    const [realRoot, realFile] = await Promise.all([realpath(uploadRoot), realpath(requestedPath)])
    if (!isInside(realRoot, realFile)) return notFound()

    const stats = await stat(realFile)
    if (!stats.isFile()) return notFound()
    filePath = realFile
    size = stats.size
    etag = `"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`
  } catch {
    // Missing file, missing uploads directory, or unreadable path.
    return notFound()
  }

  const extension = extname(filePath).toLowerCase()
  const contentType = CONTENT_TYPES[extension]

  const headers = new Headers({
    'Accept-Ranges': 'bytes',
    'Cache-Control': options.restricted ? CACHE_CONTROL_RESTRICTED : CACHE_CONTROL,
    'Content-Disposition': INLINE_EXTENSIONS.has(extension) ? 'inline' : 'attachment',
    'Content-Type': contentType ?? 'application/octet-stream',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  })
  if (extension === '.svg') headers.set('Content-Security-Policy', SVG_CSP)

  if (matchesEtag(request.headers.get('if-none-match'), etag)) {
    headers.delete('Content-Type')
    headers.delete('Content-Disposition')
    return new Response(null, { status: 304, headers })
  }

  const range = parseRange(request.headers.get('range'), size)
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${size}`)
    headers.delete('Content-Type')
    return new Response(null, { status: 416, headers })
  }

  const start = range?.start ?? 0
  const end = range?.end ?? size - 1
  const length = end - start + 1
  headers.set('Content-Length', String(length))
  if (range) headers.set('Content-Range', `bytes ${start}-${end}/${size}`)

  const status = range ? 206 : 200
  if (request.method === 'HEAD' || length === 0) {
    return new Response(null, { status, headers })
  }

  const stream = Readable.toWeb(createReadStream(filePath, { start, end })) as ReadableStream
  return new Response(stream, { status, headers })
}
