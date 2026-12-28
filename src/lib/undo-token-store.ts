/**
 * Which undo tokens have been used.
 *
 * An undo token (`@/lib/undo-token`) is valid for a day, and what it undoes
 * must happen once: redeemed a second time, the token of a ticket's first
 * deletion would roll the ticket back after it was restored, changed and
 * deleted again. So every endpoint that acts on a token records its id here,
 * in the transaction that does the work:
 *
 *   await db.$transaction(async (tx) => {
 *     const used = await claimUndoTokens(tx, tokens)   // ids used before
 *     ...act on the tokens that are not in `used`...
 *   })
 *
 * Recording and acting commit together or not at all. A token whose work
 * failed is not spent, and a token is never spent without its work done.
 *
 * Two requests with the same token: the second one's insert waits on the
 * unique key until the first transaction ends. If the first committed, the
 * second finds the id taken (and sees what the first one wrote); if the first
 * rolled back, the second records the id itself. Exactly one of them acts.
 *
 * The records live in the `RateLimit` table, which already holds short-lived
 * rows keyed by a unique (identifier, endpoint) pair and is swept regularly
 * (`cleanupExpiredRateLimits`): one row per used token, with `windowStart`
 * holding the time the token expires. After that the token is refused for its
 * age and the row can go. No table of its own, so nothing to migrate.
 *
 * IMPORTANT: server-side only.
 */

import type { Prisma } from '@/generated/prisma/client'

type Tx = Prisma.TransactionClient

/** The `endpoint` value of the rows that record used undo tokens. */
export const USED_UNDO_TOKEN_ENDPOINT = 'undo-token/used'

/**
 * The row's `identifier`. The prefix keeps it apart from the identifiers rate
 * limits use (user ids, usernames, addresses), which are deleted by name when
 * an account's limits are reset.
 */
function identifierOf(tokenId: string): string {
  return `undo-token:${tokenId}`
}

/**
 * Record tokens as used. Call first in the transaction that acts on them.
 *
 * @param tokens the verified tokens (`verifyUndoToken`)
 * @returns the ids of the tokens that had been used before: do not act on
 *          those. Every other token is now recorded, for as long as the
 *          transaction is not rolled back.
 */
export async function claimUndoTokens(
  tx: Tx,
  tokens: ReadonlyArray<{ id: string; expiresAt: number }>,
): Promise<Set<string>> {
  if (tokens.length === 0) return new Set()

  const byIdentifier = new Map(tokens.map((token) => [identifierOf(token.id), token]))
  // Sorted, so that two requests with the same tokens in another order take
  // the unique-key locks in the same order and cannot wait for each other
  const identifiers = [...byIdentifier.keys()].sort()
  // `windowStart` is a `timestamp` column holding UTC: pass UTC wall-clock text
  const expiries = identifiers.map((identifier) =>
    new Date(byIdentifier.get(identifier)?.expiresAt ?? 0)
      .toISOString()
      .slice(0, 23)
      .replace('T', ' '),
  )
  const rowIds = identifiers.map(() => crypto.randomUUID())

  const claimed = await tx.$queryRaw<{ identifier: string }[]>`
    INSERT INTO "RateLimit" ("id", "identifier", "endpoint", "count", "windowStart")
    SELECT v.id, v.identifier, ${USED_UNDO_TOKEN_ENDPOINT}, 1, v.expires::timestamp
    FROM unnest(${rowIds}::text[], ${identifiers}::text[], ${expiries}::text[])
      AS v(id, identifier, expires)
    ORDER BY v.identifier
    ON CONFLICT ("identifier", "endpoint") DO NOTHING
    RETURNING "identifier"
  `

  const claimedNow = new Set(claimed.map((row) => row.identifier))
  return new Set(
    identifiers
      .filter((identifier) => !claimedNow.has(identifier))
      .map((identifier) => byIdentifier.get(identifier)?.id ?? ''),
  )
}
