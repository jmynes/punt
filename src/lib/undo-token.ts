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
 * - the version of the data it carries (a token made before the shape of that
 *   data changed is refused instead of being written back half-understood),
 * - an expiry time.
 *
 * A token also has an id, and works once: the endpoint that acts on it records
 * the id in the same transaction (`@/lib/undo-token-store`). This module only
 * checks what a token says; it does not know whether it was used.
 *
 * Format: `u1.<payload>.<signature>`, both parts base64url. The payload is
 * deflated JSON; the signature is HMAC-SHA256 over `u1.<payload>`. The payload
 * is signed, not encrypted: it only ever contains data its holder could read.
 * The client treats the whole token as an opaque string.
 *
 * IMPORTANT: server-side only (uses node:crypto and the auth secret).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import type { Attachment } from '@/generated/prisma/client'
import { ApiError } from '@/lib/api-errors'

/** How long after a delete it can still be undone. */
export const UNDO_TOKEN_TTL_MS = 24 * 60 * 60 * 1000

const VERSION = 'u1'

/** Largest payload a token may inflate to. Tokens are server-made; this is a backstop. */
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024

export type UndoTokenKind = 'ticket' | 'activity' | 'attachment'

/** One field a change set: its name on the ticket, and its value before and after. */
export interface ActivityUndoChange {
  /** The ticket's field (`columnId`, `priority`, ...); `labels` for the label list */
  field: string
  from: unknown
  to: unknown
}

/**
 * What an `activity` token carries: the audit entries one request of the user
 * created, and the change they record. Sent back with the request that
 * reverts that change, it lets the server delete the entries (`@/lib/activity-undo`).
 */
export interface ActivityUndoData {
  ticketId: string
  /** The entries, when the request wrote one (its id is known) */
  activityIds: string[]
  /** The group the entries were written under, when the request wrote several */
  groupId: string | null
  /**
   * What the request changed. The entries are deleted only by a request that
   * puts every one of these fields back from `to` to `from`.
   */
  changes: ActivityUndoChange[]
}

/**
 * Version of `ActivityUndoData`. Raise it when the shape changes (a test
 * compares the shape with a recorded one).
 *
 * 2: `changes` added. A version 1 token named entries only, and was accepted
 * by an endpoint that deleted them without reverting anything.
 */
export const ACTIVITY_UNDO_VERSION = 2

/** What an `attachment` token carries: the attachment row a delete removed. */
export interface AttachmentUndoData {
  /** Every column of the row */
  attachment: Attachment
}

/**
 * Version of `AttachmentUndoData`. Raise it whenever the Attachment model
 * changes (a test compares the columns with a recorded list).
 */
export const ATTACHMENT_UNDO_VERSION = 1

/** Who a token is for, where it is valid and what its data looks like. */
export interface UndoTokenBinding {
  kind: UndoTokenKind
  projectId: string
  userId: string
  /**
   * The version of the data's shape: `TICKET_SNAPSHOT_VERSION` and its like.
   * A token that carries another version is refused (410).
   */
  version: number
}

/** A token that passed every check. */
export interface VerifiedUndoToken<T> {
  /** Names this token, to record that it was used (`@/lib/undo-token-store`) */
  id: string
  /** When the token stops being valid, ms since epoch */
  expiresAt: number
  data: T
}

interface Envelope {
  /** token id */
  i: string
  /** kind */
  k: UndoTokenKind
  /** project id */
  p: string
  /** user id */
  u: string
  /** version of the data */
  v: number
  /** expiry, ms since epoch */
  e: number
  /** the data */
  d: unknown
}

/** What a token made by another version of the app is refused with. */
export const UNDO_VERSION_MISMATCH_MESSAGE =
  'This undo was made by an earlier version of the app and can no longer be used'

/** What a token that was used before is refused with, when its work is no longer in place. */
export const UNDO_ALREADY_USED_MESSAGE = 'This undo has already been used'

/**
 * An undo token was refused. The message is safe to show to the user.
 *
 * - 400: not a token this server issued (malformed, altered, wrong kind)
 * - 403: issued to another user or for another project
 * - 410: expired, made by another version of the app, or already used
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
    i: randomBytes(16).toString('base64url'),
    k: binding.kind,
    p: binding.projectId,
    u: binding.userId,
    v: binding.version,
    e: now + UNDO_TOKEN_TTL_MS,
    d: data,
  }
  const payload = deflateRawSync(Buffer.from(serialize(envelope), 'utf8')).toString('base64url')
  const signed = `${VERSION}.${payload}`
  return `${signed}.${sign(key, signed).toString('base64url')}`
}

/**
 * Check a token and return the data it carries, with the id to record its use
 * under.
 *
 * The signature is checked before anything in the token is read, so only data
 * this server produced is ever parsed.
 *
 * This says the token is genuine, the caller's and in date. It does not say
 * the token is unused: act on it only together with `claimUndoTokens`
 * (`@/lib/undo-token-store`), in one transaction.
 *
 * @throws UndoTokenError when the token is not valid for this user, project,
 *         kind and data version
 */
export function verifyUndoToken<T>(
  token: string,
  binding: UndoTokenBinding,
  now: number = Date.now(),
): VerifiedUndoToken<T> {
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
  // After the checks above, so that only the token's owner learns this. A
  // token from before tokens had versions and ids has neither.
  if (envelope.v !== binding.version || typeof envelope.i !== 'string' || envelope.i === '') {
    throw new UndoTokenError(410, UNDO_VERSION_MISMATCH_MESSAGE)
  }
  return { id: envelope.i, expiresAt: envelope.e, data: envelope.d as T }
}
