/**
 * Paths of uploaded files: the part of a `/uploads/...` URL after the prefix,
 * which is also the file's path below the uploads directory and the `path` of
 * its Upload row.
 *
 * Pure string functions, shared by the server (who may read a file:
 * `upload-access.ts`), the backfill (`upload-backfill.ts`) and its script.
 * No imports, so a standalone script can load this without the `@/` alias.
 */

/** Where every uploaded file is served from. */
export const UPLOAD_URL_PREFIX = '/uploads/'

/**
 * Folders of the uploads directory whose files anyone may read, signed in or
 * not: avatars appear next to names everywhere, and the login page shows the
 * logo. Only the avatar and logo routes write there, and what they write is
 * an image they re-encoded themselves.
 */
export const PUBLIC_UPLOAD_FOLDERS: readonly string[] = ['avatars', 'branding']

/**
 * Whether a request path (the segments after `/uploads/`) names a file in a
 * public folder. Compared exactly: `Avatars/x` is not public.
 */
export function isPublicUploadPath(segments: readonly string[]): boolean {
  return segments.length === 2 && PUBLIC_UPLOAD_FOLDERS.includes(segments[0])
}

/**
 * A name POST /api/upload can have given a file: letters, digits, `-` and `_`,
 * then one extension. Files are stored directly in the uploads directory, so
 * a stored path has no folder.
 */
const STORED_UPLOAD_NAME = /^[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/

/** Whether a string can be the path of a file POST /api/upload stored. */
export function isStoredUploadPath(path: string): boolean {
  return path.length <= 255 && STORED_UPLOAD_NAME.test(path)
}

/**
 * The stored path a URL points at, or null when it is not the URL of a file
 * POST /api/upload stored (another site, an avatar, a nested path).
 */
export function uploadPathFromUrl(url: string): string | null {
  if (!url.startsWith(UPLOAD_URL_PREFIX)) return null
  const path = url.slice(UPLOAD_URL_PREFIX.length)
  return isStoredUploadPath(path) ? path : null
}

/**
 * `/uploads/<name>` wherever it occurs in a text, as a description or comment
 * embeds it: `![alt](/uploads/a.png)`, `<img src="/uploads/a.png">`, with a
 * base path or an origin in front (`/punt/uploads/a.png`,
 * `https://host/uploads/a.png`), or bare.
 *
 * A name followed by `/` is a folder (`/uploads/avatars/...`) and is not
 * matched; a trailing dot is punctuation, not part of the name.
 */
const UPLOAD_URL_IN_TEXT = /\/uploads\/([A-Za-z0-9_-]+\.[A-Za-z0-9]+)(?![A-Za-z0-9_/-])/g

/** Every distinct stored path that a text refers to, in order of appearance. */
export function extractUploadPaths(text: string | null | undefined): string[] {
  if (!text) return []
  const paths = new Set<string>()
  for (const match of text.matchAll(UPLOAD_URL_IN_TEXT)) {
    if (isStoredUploadPath(match[1])) paths.add(match[1])
  }
  return [...paths]
}
