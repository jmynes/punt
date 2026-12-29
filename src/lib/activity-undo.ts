/**
 * Undoing a change takes its history with it, in the request that reverts it.
 *
 * A ticket's history must not be something a member can erase. So there is no
 * request that deletes history entries. What there is: the request that
 * changes a ticket (PATCH of the ticket, or the placement request) can carry
 * the activity undo tokens of the change it takes back. The server answered
 * that change with the token: it names the entries the change wrote and the
 * fields it changed, from which value to which, signed for the user who made
 * it (`@/lib/undo-token`).
 *
 * In the transaction of the reverting request, under the project's lock and
 * before anything is written, `takeBackActivity`
 *
 *   1. records each token as used (`claimUndoTokens`): a token works once. A
 *      token that was used before takes nothing back, and the request goes on
 *      as an ordinary change. (A retry after a lost answer is such a request:
 *      by then it changes nothing, and writes nothing.)
 *   2. checks, for the ticket as it is stored at that moment, that the
 *      request is the reversal of the token's change: every field the change
 *      set still has the value it was set to, and the request leaves it with
 *      the value it had before. A request that carries a valid token and does
 *      anything else removes nothing.
 *   3. checks that nobody has changed one of those fields since (no later
 *      history entry for them). If somebody has, the entries stay and the
 *      request is an ordinary change that writes its own entry: the history
 *      then reads change, their change, this change, which is what happened.
 *   4. deletes the entries the token names, and tells the caller which fields
 *      it took back, so that the caller writes no entries for the reversal.
 *
 * The history is then exactly what it was before the change. A redo is an
 * ordinary change: it writes entries and is answered with a new token.
 *
 * Not taken back: the sprint-history rows of a sprint change, and the
 * "blocker resolved" entries a resolution writes on other tickets.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'
import {
  ACTIVITY_UNDO_VERSION,
  type ActivityUndoChange,
  type ActivityUndoData,
  issueUndoToken,
  type VerifiedUndoToken,
  verifyUndoToken,
} from '@/lib/undo-token'
import { claimUndoTokens } from '@/lib/undo-token-store'

type Tx = Prisma.TransactionClient

/** The most tokens one request may carry (a bulk edit of that many tickets). */
export const MAX_ACTIVITY_UNDO_TOKENS = 500

/** Fields whose changes are not history: never part of a token. */
const INTERNAL_FIELDS = new Set(['order', 'updatedAt', 'resolvedAt'])

/** The name a ticket field has in the history (`TicketActivity.field`). */
export function activityFieldName(field: string): string {
  if (field === 'columnId') return 'status'
  if (field === 'assigneeId') return 'assignee'
  if (field === 'sprintId') return 'sprint'
  return field
}

/** A ticket's fields as a change is checked against: every field a token can name. */
const UNDOABLE_SELECT = {
  id: true,
  title: true,
  description: true,
  type: true,
  priority: true,
  columnId: true,
  assigneeId: true,
  creatorId: true,
  sprintId: true,
  parentId: true,
  storyPoints: true,
  estimate: true,
  resolution: true,
  startDate: true,
  dueDate: true,
  environment: true,
  affectedVersion: true,
  fixVersion: true,
  labels: { select: { id: true } },
} satisfies Prisma.TicketSelect

/**
 * Equal as far as a change is concerned. A token went through JSON, and text
 * in it that reads as a date comes back as a date: when either side is one,
 * the two are compared as moments. Lists (labels) are compared by content.
 */
function same(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a ?? null) === (b ?? null)
  }
  if (a instanceof Date || b instanceof Date) {
    return new Date(a as string | Date).getTime() === new Date(b as string | Date).getTime()
  }
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return a === b
}

/**
 * The token a change is answered with: what lets the user who made it take
 * its history back by reverting it.
 *
 * @param changes what the request changed, by the ticket's field names
 *        (`computeTicketChanges`); labels as the sorted list of their ids
 * @returns null when the change wrote no entries, or no token can be signed
 */
export function issueActivityUndoToken(params: {
  projectId: string
  userId: string
  ticketId: string
  activityIds: string[]
  groupId: string | null
  changes: ReadonlyArray<{ field: string; oldValue: unknown; newValue: unknown }>
}): string | null {
  const { projectId, userId, ticketId, activityIds, groupId } = params
  if (activityIds.length === 0 && !groupId) return null
  const changes: ActivityUndoChange[] = params.changes
    .filter((change) => !INTERNAL_FIELDS.has(change.field))
    .map((change) => ({
      field: change.field,
      from: change.oldValue ?? null,
      to: change.newValue ?? null,
    }))
  return issueUndoToken({ kind: 'activity', projectId, userId, version: ACTIVITY_UNDO_VERSION }, {
    ticketId,
    activityIds,
    groupId,
    changes,
  } satisfies ActivityUndoData)
}

/**
 * Check the activity undo tokens of a request: each must be genuine, this
 * user's, for this project and in date.
 *
 * @throws UndoTokenError (400, 403 or 410) for a token that is not
 */
export function verifyActivityUndoTokens(
  tokens: readonly string[] | undefined,
  binding: { projectId: string; userId: string },
): VerifiedUndoToken<ActivityUndoData>[] {
  return (tokens ?? []).map((token) =>
    verifyUndoToken<ActivityUndoData>(token, {
      kind: 'activity',
      ...binding,
      version: ACTIVITY_UNDO_VERSION,
    }),
  )
}

/**
 * Take back the history of the changes this request reverts.
 *
 * Call in the transaction that carries the request out, under the project's
 * lock and before the tickets are written.
 *
 * @param tokens the request's tokens (`verifyActivityUndoTokens`)
 * @param writes for each ticket the request changes, the fields it writes
 *        with their new values (labels as a list of ids); a field left out
 *        keeps its value
 * @returns for each ticket, the fields whose change was taken back: write no
 *          history for those. Empty for a ticket whose token was used before,
 *          names another ticket, or is not reverted by this request.
 */
export async function takeBackActivity(
  tx: Tx,
  tokens: ReadonlyArray<VerifiedUndoToken<ActivityUndoData>>,
  writes: ReadonlyMap<string, Record<string, unknown>>,
): Promise<Map<string, Set<string>>> {
  const takenBack = new Map<string, Set<string>>()
  if (tokens.length === 0) return takenBack

  // Spent whatever comes of it, as long as the transaction commits
  const used = await claimUndoTokens(tx, tokens)
  const named = tokens.filter((token) => writes.has(token.data.ticketId))
  if (named.length === 0) return takenBack

  const stored = await tx.ticket.findMany({
    where: { id: { in: [...new Set(named.map((token) => token.data.ticketId))] } },
    select: UNDOABLE_SELECT,
  })
  const storedById = new Map(stored.map((ticket) => [ticket.id, ticket]))
  const took = (ticketId: string, fields: string[]) => {
    if (fields.length === 0) return
    takenBack.set(ticketId, new Set([...(takenBack.get(ticketId) ?? []), ...fields]))
  }

  for (const { id, data } of named) {
    const ticket = storedById.get(data.ticketId)
    const written = writes.get(data.ticketId)
    const changes = Array.isArray(data.changes) ? data.changes : []
    if (!ticket || !written || changes.length === 0) continue

    const now = (field: string): unknown =>
      field === 'labels'
        ? ticket.labels.map((label) => label.id).sort()
        : (ticket as Record<string, unknown>)[field]
    const afterwards = (field: string): unknown => {
      if (!(field in written) || written[field] === undefined) return now(field)
      const value = written[field]
      return field === 'labels' && Array.isArray(value) ? [...value].sort() : value
    }

    if (used.has(id)) {
      // The same undo again (its first answer was lost, or it was sent
      // twice): the fields are back already. The caller read the ticket
      // before it had the lock and may think it is changing them: a field
      // this request leaves as it is stored is not a change to write down.
      took(
        data.ticketId,
        changes
          .filter((change) => same(now(change.field), afterwards(change.field)))
          .map((change) => change.field),
      )
      continue
    }
    // The reversal, exactly: every field is still as the change left it, and
    // this request puts back what was there before
    const reverts = changes.every(
      (change) => same(now(change.field), change.to) && same(afterwards(change.field), change.from),
    )
    if (!reverts) continue

    const entries = await tx.ticketActivity.findMany({
      where: {
        ticketId: data.ticketId,
        OR: [
          { id: { in: data.activityIds } },
          ...(data.groupId ? [{ groupId: data.groupId }] : []),
        ],
      },
      select: { id: true, createdAt: true },
    })
    if (entries.length === 0) continue
    const entryIds = entries.map((entry) => entry.id)

    // Somebody changed one of these fields since (and it was changed back):
    // the history stays whole
    const since = new Date(Math.min(...entries.map((entry) => entry.createdAt.getTime())))
    const later = await tx.ticketActivity.count({
      where: {
        ticketId: data.ticketId,
        id: { notIn: entryIds },
        field: { in: changes.map((change) => activityFieldName(change.field)) },
        createdAt: { gte: since },
      },
    })
    if (later > 0) continue

    await tx.ticketActivity.deleteMany({ where: { id: { in: entryIds } } })
    took(
      data.ticketId,
      changes.map((change) => change.field),
    )
  }
  return takenBack
}
