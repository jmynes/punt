/**
 * Undo tokens: what the server hands out when it deletes something, and the
 * only thing it accepts to bring it back.
 *
 * Undo needs data the server no longer has (a deleted ticket with its
 * comments, authors and history). The client cannot be trusted to send that
 * data back: an endpoint that re-creates whatever it is given lets any member
 * write comments under another user's name or invent audit entries. So the
 * server keeps authorship of the data. When it deletes, it packs what it
 * deleted into a token signed with a key only it has; undo sends the token
 * back unchanged, and the restore endpoints accept nothing else.
 *
 * A token is bound to
 * - a kind (a ticket token cannot be used where an activity token is expected),
 * - the project it was issued in,
 * - the user it was issued to (nobody else can redeem it),
 * - an expiry time.
 *
 * Format: `u1.<payload>.<signature>`, both parts base64url. The payload is
 * deflated JSON; the signature is HMAC-SHA256 over `u1.<payload>`. The payload
 * is signed, not encrypted: it only ever contains data its holder could read.
 * The client treats the whole token as an opaque string.
 *
 * IMPORTANT: server-side only (uses node:crypto and the auth secret).
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { ApiError } from '@/lib/api-errors'

/** How long after a delete it can still be undone. */
export const UNDO_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

const VERSION = 'u1'

/** Largest payload a token may inflate to. Tokens are server-made; this is a backstop. */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024

export type UndoTokenKind = 'ticket' | 'activity'

/** What an `activity` token carries: audit entries one request of the user created. */
export interface ActivityUndoData {
  ticketId: string
  /** The entries, when the request wrote one (its id is known) */
  activityIds: string[]
  /** The group the entries were written under, when the request wrote several */
  groupId: string | null
}

/** Who a token is for and where it is valid. */
export interface UndoTokenBinding {
  kind: UndoTokenKind
  projectId: string
  userId: string
}

interface Envelope {
  /** kind */
  k: UndoTokenKind
  /** project id */
  p: string
  /** user id */
  u: string
  /** expiry, ms since epoch */
  e: number
  /** the data */
  d: unknown
}

/**
 * An undo token was refused. The message is safe to show to the user.
 *
 * - 400: not a token this server issued (malformed, altered, wrong kind)
 * - 403: issued to another user or for another project
 * - 410: expired
 */
export class UndoTokenError extends ApiError {
  constructor(status: 400 | 403 | 410, message: string) {
    super(status, message)
    this.name = 'UndoTokenError'
  }
}

/**
 * The signing key: derived from the auth secret, so tokens cannot be confused
 * with anything else signed with that secret. Null when no secret is set.
 */
function signingKey(): Buffer | null {
  const secret = process.env.AUTH_SECRET
  if (!secret) return null
  return createHmac('sha256', secret).update('punt/undo-token/v1').digest()
}

function sign(key: Buffer, signed: string): Buffer {
  return createHmac('sha256', key).update(signed).digest()
}

/** JSON with dates kept as dates: `Date` <-> `{ "$date": ms }`. */
function serialize(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, encoded) {
    // `encoded` is already a string for a Date (toJSON ran first): look at the original
    const original = this[key]
    return original instanceof Date ? { $date: original.getTime() } : encoded
  })
}

function deserialize(json: string): unknown {
  return JSON.parse(json, (_key, value) => {
    if (
      value !== null &&
      typeof value === 'object' &&
      typeof (value as { $date?: unknown }).$date === 'number' &&
      Object.keys(value).length === 1
    ) {
      return new Date((value as { $date: number }).$date)
    }
    return value
  })
}

/**
 * Sign `data` into a token for the given user and project.
 *
 * Dates inside `data` survive the round trip as `Date` objects.
 *
 * @returns the token, or null when the server has no secret to sign with (the
 *          action then simply cannot be undone)
 */
export function issueUndoToken(
  binding: UndoTokenBinding,
  data: unknown,
  now: number = Date.now(),
): string | null {
  const key = signingKey()
  if (!key) return null

  const envelope: Envelope = {
    k: binding.kind,
    p: binding.projectId,
    u: binding.userId,
    e: now + UNDO_TOKEN_TTL_MS,
    d: data,
  }
  const payload = deflateRawSync(Buffer.from(serialize(envelope), 'utf8')).toString('base64url')
  const signed = `${VERSION}.${payload}`
  return `${signed}.${sign(key, signed).toString('base64url')}`
}

/**
 * Check a token and return the data it carries.
 *
 * The signature is checked before anything in the token is read, so only data
 * this server produced is ever parsed.
 *
 * @throws UndoTokenError when the token is not valid for this user, project and kind
 */
export function redeemUndoToken<T>(
  token: string,
  binding: UndoTokenBinding,
  now: number = Date.now(),
): T {
  const invalid = () => new UndoTokenError(400, 'This undo is not valid')

  const key = signingKey()
  if (!key) throw invalid()

  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== VERSION) throw invalid()
  const [, payload, signature] = parts

  const expected = sign(key, `${VERSION}.${payload}`)
  const given = Buffer.from(signature, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw invalid()

  let envelope: Envelope
  try {
    const json = inflateRawSync(Buffer.from(payload, 'base64url'), {
      maxOutputLength: MAX_PAYLOAD_BYTES,
    }).toString('utf8')
    envelope = deserialize(json) as Envelope
  } catch {
    throw invalid()
  }

  if (envelope.k !== binding.kind) throw invalid()
  if (envelope.u !== binding.userId) {
    throw new UndoTokenError(403, 'Forbidden: this undo belongs to another user')
  }
  if (envelope.p !== binding.projectId) {
    throw new UndoTokenError(403, 'Forbidden: this undo belongs to another project')
  }
  if (now >= envelope.e) {
    throw new UndoTokenError(410, 'This undo has expired')
  }
  return envelope.d as T
}
