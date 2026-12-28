/**
 * Content check for attachment uploads: the bytes of a file must match the
 * type the client declared, because the declared type decides the extension
 * the file is stored under and the Content-Type it is later served with.
 */

import { fileTypeFromBuffer } from 'file-type'

/**
 * What `file-type` must report for content declared as each built-in upload
 * type. These formats all start with a signature, so content it cannot
 * identify is not one of them.
 */
const EXPECTED_SIGNATURES: Record<string, readonly string[]> = {
  'image/jpeg': ['image/jpeg'],
  // An animated PNG is a PNG file
  'image/png': ['image/png', 'image/apng'],
  'image/gif': ['image/gif'],
  'image/webp': ['image/webp'],
  // M4V is the MP4 container with an Apple brand
  'video/mp4': ['video/mp4', 'video/x-m4v'],
  'video/webm': ['video/webm'],
  'video/ogg': ['video/ogg'],
  'video/quicktime': ['video/quicktime'],
  'application/pdf': ['application/pdf'],
  // Legacy Office files are OLE compound files. The container is all the
  // signature identifies, so a .doc and an .xls look the same here.
  'application/msword': ['application/x-cfb'],
  'application/vnd.ms-excel': ['application/x-cfb'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': [
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ],
}

/** Built-in types with no signature: any text is valid content for them. */
const TEXT_TYPES = new Set(['text/plain', 'text/csv'])

/** How much of a text upload is inspected for a leading markup document. */
const MARKUP_PREFIX_BYTES = 2048

/**
 * How an HTML, SVG or XML document (or a script) begins. Fragments that are
 * common at the top of ordinary text files, such as `<p>`, `<div>` or an
 * e-mail address in angle brackets, are deliberately not listed.
 */
const MARKUP_DOCUMENT_START = /^<(?:\?xml|!doctype|(?:html|head|body|svg|script|iframe)(?=[\s/>]))/i

/** Decode the start of a text upload, honouring a UTF-8 or UTF-16 byte order mark. */
function decodePrefix(buffer: Buffer): string {
  const prefix = buffer.subarray(0, MARKUP_PREFIX_BYTES)
  if (prefix[0] === 0xff && prefix[1] === 0xfe) return prefix.subarray(2).toString('utf16le')
  if (prefix[0] === 0xfe && prefix[1] === 0xff) {
    // UTF-16 big endian: swap each byte pair, then decode as little endian
    const swapped = Buffer.from(prefix.subarray(2, 2 + ((prefix.length - 2) & ~1)))
    return swapped.swap16().toString('utf16le')
  }
  if (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) {
    return prefix.subarray(3).toString('latin1')
  }
  // latin1 maps every byte to one character, which is all the ASCII patterns need
  return prefix.toString('latin1')
}

/**
 * Whether text content begins like an HTML, SVG or XML document.
 *
 * Leading whitespace, a byte order mark and comments are skipped, since a
 * document may start with any of them. Only the start is examined: text that
 * mentions tags further down is ordinary text.
 */
export function startsLikeMarkupDocument(buffer: Buffer): boolean {
  let text = decodePrefix(buffer).trimStart()
  while (text.startsWith('<!--')) {
    const end = text.indexOf('-->')
    if (end === -1) return false
    text = text.slice(end + 3).trimStart()
  }
  return MARKUP_DOCUMENT_START.test(text)
}

export type UploadContentCheck =
  | { ok: true }
  | {
      ok: false
      /** What the content was identified as; null when it has no known signature */
      detected: string | null
    }

/**
 * Check that the content of an upload matches its declared MIME type.
 *
 * - Built-in image, video, PDF and Office types: the signature must be the
 *   one of the declared type.
 * - `text/plain` and `text/csv` (no signature): accepted unless the content is
 *   identified as another format or begins like an HTML, SVG or XML document.
 * - Any other type an administrator has allowed: identified content must be
 *   the declared type or another allowed type; unidentified content is accepted.
 *
 * @param buffer - The uploaded bytes
 * @param declaredType - The MIME type the client declared (already known to be allowed)
 * @param allowedTypes - Every MIME type uploads currently accept
 */
export async function checkUploadContent(
  buffer: Buffer,
  declaredType: string,
  allowedTypes: readonly string[],
): Promise<UploadContentCheck> {
  // Parameters such as "; codecs=opus" are not part of the type
  const detected = (await fileTypeFromBuffer(buffer))?.mime.split(';')[0].trim() ?? null

  const expected = EXPECTED_SIGNATURES[declaredType]
  if (expected) {
    return detected !== null && expected.includes(detected) ? { ok: true } : { ok: false, detected }
  }

  if (TEXT_TYPES.has(declaredType)) {
    if (detected !== null) return { ok: false, detected }
    if (startsLikeMarkupDocument(buffer)) return { ok: false, detected: 'markup' }
    return { ok: true }
  }

  if (detected !== null && detected !== declaredType && !allowedTypes.includes(detected)) {
    return { ok: false, detected }
  }
  return { ok: true }
}
