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

/** How much of a text upload is inspected to decide that it really is text. */
const TEXT_PREFIX_BYTES = 8192

/** Control characters that do not occur in text: everything below U+0020 except tab, LF and CR, and DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const NON_TEXT_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/**
 * Whether the start of a buffer is text: it decodes as UTF-8 (or as UTF-16
 * when it begins with a byte order mark) and holds no NUL or other control
 * character besides tab, line feed and carriage return.
 *
 * `file-type` identifies several binary formats by two or three leading bytes
 * ("BM", "MZ", "ID3", "CWS", "%!"), which ordinary text can begin with: a CSV
 * whose first cell is "BMW sales" is reported as a bitmap. Real files of those
 * formats fail this test within their first bytes (headers are full of NULs).
 */
export function looksLikeText(buffer: Buffer): boolean {
  const prefix = buffer.subarray(0, TEXT_PREFIX_BYTES)
  let encoding = 'utf-8'
  let bytes: Uint8Array = prefix
  if (prefix[0] === 0xff && prefix[1] === 0xfe) encoding = 'utf-16le'
  else if (prefix[0] === 0xfe && prefix[1] === 0xff) encoding = 'utf-16be'
  // A cut in the middle of a UTF-16 code unit is not an error in the file
  if (encoding !== 'utf-8') bytes = prefix.subarray(0, prefix.length & ~1)

  let text: string
  try {
    // `stream` tolerates a character cut off by the end of the prefix
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes, {
      stream: buffer.length > prefix.length,
    })
  } catch {
    return false
  }
  return !NON_TEXT_CHARACTER.test(text)
}

/** How a PostScript document begins: text, but a program rather than prose. */
const POSTSCRIPT_START = '%!PS'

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

/**
 * Whether content that `file-type` identified as some other format is in fact
 * text (see `looksLikeText`) and can be stored as the text type it was
 * declared as. Markup and PostScript documents are text too, and are not.
 */
function isTextDespiteSignature(buffer: Buffer): boolean {
  if (startsLikeMarkupDocument(buffer)) return false
  if (buffer.subarray(0, POSTSCRIPT_START.length).toString('latin1') === POSTSCRIPT_START) {
    return false
  }
  return looksLikeText(buffer)
}

/** How much of the end of a file is searched for the trailer of a PDF. */
const PDF_TRAILER_BYTES = 2048

/**
 * Whether content is laid out as a PDF file: the version header at the start
 * and, at the end, the `startxref` offset followed by `%%EOF` that a reader
 * starts from. The four bytes "%PDF" alone also begin a text about PDF.
 */
function hasPdfStructure(buffer: Buffer): boolean {
  if (!/^%PDF-\d\.\d/.test(buffer.subarray(0, 8).toString('latin1'))) return false
  const tail = buffer.subarray(Math.max(0, buffer.length - PDF_TRAILER_BYTES)).toString('latin1')
  return /startxref\s+\d+\s+%%EOF/.test(tail)
}

/**
 * Whether identified content is a real file of the identified format, and
 * not text that merely begins like one. Several signatures are short enough
 * for ordinary text to start with them: `file-type` reports "GIFT ideas" as a
 * GIF image, "Get free shipping" as a QuickTime video (bytes 4 to 7 are
 * "free") and "%PDF is ..." as a PDF.
 *
 * A real image, video or Office file is not text (see `looksLikeText`). A
 * PDF can be text from the first byte to the last, so text identified as a
 * PDF counts as one when it also has the structure of a PDF file.
 */
function isRealFile(buffer: Buffer, detected: string | null): boolean {
  if (detected === null) return false
  if (!looksLikeText(buffer)) return true
  return detected === 'application/pdf' && hasPdfStructure(buffer)
}

export type UploadContentCheck =
  | {
      ok: true
      /**
       * The type to store and serve the file as. Usually the declared type;
       * the identified one when a real file carried the wrong label.
       */
      type: string
    }
  | {
      ok: false
      /** What the content was identified as; null when it has no known signature */
      detected: string | null
    }

/**
 * The built-in type that identified content really is, for signatures that
 * belong to exactly one type. (An OLE container is either a .doc or an .xls,
 * so it has no entry.)
 */
const TYPE_BY_SIGNATURE = new Map<string, string>()
{
  const owners = new Map<string, string[]>()
  for (const [type, signatures] of Object.entries(EXPECTED_SIGNATURES)) {
    for (const signature of signatures) {
      owners.set(signature, [...(owners.get(signature) ?? []), type])
    }
  }
  for (const [signature, types] of owners) {
    if (types.length === 1) TYPE_BY_SIGNATURE.set(signature, types[0])
  }
}

/**
 * The allowed built-in type that mislabelled content really is, or null when
 * it cannot be told (no signature, an ambiguous one, or a type not allowed).
 */
function relabel(detected: string | null, allowedTypes: readonly string[]): string | null {
  if (detected === null) return null
  const actual = TYPE_BY_SIGNATURE.get(detected)
  return actual !== undefined && allowedTypes.includes(actual) ? actual : null
}

/**
 * Check that the content of an upload matches its declared MIME type, and say
 * which type to store it as.
 *
 * - Built-in image, video, PDF and Office types: the signature must be the
 *   one of the declared type.
 * - `text/plain` and `text/csv` (no signature): accepted unless the content
 *   begins like an HTML, SVG or XML document, or is a file of another
 *   format. Content identified as another format is still taken as text
 *   when it is text: a short signature such as "BM" or "GIF" also matches
 *   the start of ordinary text.
 * - Any other type an administrator has allowed: identified content must be
 *   the declared type or another allowed type; unidentified content is accepted.
 *
 * A real file with the wrong label (the browser derives the declared type from
 * the extension, and a WebP saved as `.jpg` is common) is not refused when its
 * content is identified as another allowed built-in type: the result names
 * that type, and the caller stores and serves the file as what it really is.
 * Only a real file (see `isRealFile`): text that begins like a signature
 * ("GIF89a is a format...") stays the text it was declared as, and is refused
 * when it was declared as anything else.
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
  if (expected || TEXT_TYPES.has(declaredType)) {
    const matches = expected
      ? detected !== null && expected.includes(detected)
      : detected === null && !startsLikeMarkupDocument(buffer)
    if (matches) return { ok: true, type: declaredType }

    const actual = isRealFile(buffer, detected) ? relabel(detected, allowedTypes) : null
    if (actual !== null) return { ok: true, type: actual }

    // Identified as another format, but declared as text and text: a short
    // signature ("BM", "MZ", "GIF", ...) also matches ordinary text
    if (!expected && detected !== null && isTextDespiteSignature(buffer)) {
      return { ok: true, type: declaredType }
    }
    return { ok: false, detected: detected ?? (expected ? null : 'markup') }
  }

  if (detected !== null && detected !== declaredType && !allowedTypes.includes(detected)) {
    return { ok: false, detected }
  }
  return { ok: true, type: declaredType }
}
