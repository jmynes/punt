import { db } from '@/lib/db'
import { logger } from '@/lib/logger'
import { REVOKED_SESSION_ENDPOINT } from '@/lib/session-revocation'
import { USED_UNDO_TOKEN_ENDPOINT } from '@/lib/undo-token-store'

interface RateLimitConfig {
  limit: number
  windowMs: number
}

// Rate limit configurations. Every limited endpoint must be listed here.
export const RATE_LIMITS = {
  'auth/login': { limit: 10, windowMs: 15 * 60 * 1000 }, // 10 failed attempts per 15 min
  'auth/register': { limit: 5, windowMs: 60 * 60 * 1000 }, // 5 attempts per hour
  'auth/forgot-password': { limit: 3, windowMs: 60 * 60 * 1000 }, // 3 per hour per email, and per client
  'auth/reset-password': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 attempts per 15 min
  'auth/send-verification': { limit: 3, windowMs: 60 * 60 * 1000 }, // 3 per hour per user
  'auth/verify-email': { limit: 10, windowMs: 15 * 60 * 1000 }, // 10 per 15 min per IP
  // Failed password or 2FA confirmations before a sensitive action, per user,
  // shared by every route that calls requireReauth() (see reauth.ts)
  'auth/reauth': { limit: 5, windowMs: 15 * 60 * 1000 },
  'admin/users': { limit: 20, windowMs: 60 * 1000 }, // 20 per minute
  'admin/email-test': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 test emails per 15 min
  'auth/2fa': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 failed TOTP attempts per 15 min
  'me/2fa': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 2FA management attempts per 15 min
  'me/password': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 attempts per 15 min
  'me/email': { limit: 5, windowMs: 15 * 60 * 1000 }, // 5 attempts per 15 min
  'me/account/delete': { limit: 3, windowMs: 60 * 60 * 1000 }, // 3 attempts per hour
  'projects/create': { limit: 10, windowMs: 60 * 60 * 1000 }, // 10 projects per hour
  'projects/members/add': { limit: 10, windowMs: 15 * 60 * 1000 }, // 10 wrong guesses of a user per 15 min, per person
} as const satisfies Record<string, RateLimitConfig>

export type RateLimitEndpoint = keyof typeof RATE_LIMITS

export interface RateLimitResult {
  /** Whether this request may proceed. When false, answer 429. */
  allowed: boolean
  /** Requests left in the current window after this one. */
  remaining: number
  /** When the current window ends and the counter starts again. */
  resetAt: Date
}

export interface RefundableRateLimitResult extends RateLimitResult {
  /**
   * Give back the slot this attempt took, because it turned out not to be a
   * failure. Safe to call more than once, and a no-op for a denied attempt.
   */
  refund: () => Promise<void>
}

/** How often one server process sweeps expired counters out of the table. */
const CLEANUP_INTERVAL_MS = 60 * 1000
let lastCleanupAt = 0

/**
 * `windowStart` is a `timestamp` column holding UTC (as Prisma writes it), so
 * raw SQL passes UTC wall-clock text and casts it: the result does not depend
 * on the time zone of the database session.
 */
function toSqlTimestamp(date: Date): string {
  return date.toISOString().slice(0, 23).replace('T', ' ')
}

/**
 * Take one slot from a rate limit, and say whether the request may proceed.
 *
 * Checking and counting are one atomic statement, on purpose: there is no way
 * to look at a limit without counting toward it, so a route cannot check a
 * limit and forget to record the attempt, and simultaneous requests cannot all
 * pass a check before any of them is counted.
 *
 * By default every call counts, whatever the request goes on to do.
 *
 * For login-style endpoints where only failures should count, pass
 * `{ countOnly: 'failures' }`. The slot is still taken up front (so a burst of
 * guesses is limited before any password is checked), and the caller hands it
 * back with `refund()` once the attempt has succeeded. An attempt that is never
 * refunded counts, so forgetting the refund errs on the side of limiting.
 *
 * The counter never goes above the limit, and a denied request leaves its
 * counter untouched: nothing is written and the window is not extended.
 */
export async function consumeRateLimit(
  identifier: string,
  endpoint: RateLimitEndpoint,
  options: { countOnly: 'failures' },
): Promise<RefundableRateLimitResult>
// The plain form is declared last so that it is the signature tools see when
// they pick one (`vi.mocked(consumeRateLimit)` in route tests, for instance).
export async function consumeRateLimit(
  identifier: string,
  endpoint: RateLimitEndpoint,
): Promise<RateLimitResult>
export async function consumeRateLimit(
  identifier: string,
  endpoint: RateLimitEndpoint,
  options?: { countOnly: 'failures' },
): Promise<RateLimitResult | RefundableRateLimitResult> {
  const result = await takeSlot(identifier, endpoint)
  await cleanupIfDue()

  if (options?.countOnly !== 'failures') {
    return result.outcome
  }

  let refunded = !result.outcome.allowed
  return {
    ...result.outcome,
    refund: async () => {
      if (refunded) return
      refunded = true
      // Only the window the slot was taken from: if that window has ended or
      // the counter was cleared, there is nothing left to give back.
      await db.rateLimit.updateMany({
        where: { identifier, endpoint, windowStart: result.windowStart, count: { gt: 0 } },
        data: { count: { decrement: 1 } },
      })
    },
  }
}

async function takeSlot(
  identifier: string,
  endpoint: RateLimitEndpoint,
): Promise<{ outcome: RateLimitResult; windowStart: Date }> {
  const { limit, windowMs } = RATE_LIMITS[endpoint]

  // One pass is the norm. Another is needed only after losing a race to create
  // the counter, or when it is cleared between the two queries below.
  for (let pass = 0; pass < 3; pass++) {
    const now = new Date()
    const startedAt = toSqlTimestamp(now)
    const expiredAt = toSqlTimestamp(new Date(now.getTime() - windowMs))

    // One statement, atomic under concurrency. The UPDATE takes a slot from a
    // counter that has room (or restarts an expired one); the row lock makes
    // simultaneous requests take turns, and each re-checks the WHERE against
    // the committed count. The INSERT starts a counter when there is none. A
    // live counter at its limit matches neither, so a denied request returns
    // no row and writes nothing.
    const taken = await db.$queryRaw<{ count: number; windowStartMs: number }[]>`
      WITH updated AS (
        UPDATE "RateLimit" SET
          "count" = CASE
            WHEN "windowStart" <= ${expiredAt}::timestamp THEN 1
            ELSE "count" + 1
          END,
          "windowStart" = CASE
            WHEN "windowStart" <= ${expiredAt}::timestamp THEN ${startedAt}::timestamp
            ELSE "windowStart"
          END
        WHERE "identifier" = ${identifier}
          AND "endpoint" = ${endpoint}
          AND ("windowStart" <= ${expiredAt}::timestamp OR "count" < ${limit}::integer)
        RETURNING "count", "windowStart"
      ), inserted AS (
        INSERT INTO "RateLimit" ("id", "identifier", "endpoint", "count", "windowStart")
        SELECT ${crypto.randomUUID()}, ${identifier}, ${endpoint}, 1, ${startedAt}::timestamp
        WHERE NOT EXISTS (SELECT 1 FROM updated)
        ON CONFLICT ("identifier", "endpoint") DO NOTHING
        RETURNING "count", "windowStart"
      )
      SELECT
        "count",
        ROUND(EXTRACT(EPOCH FROM "windowStart") * 1000)::float8 AS "windowStartMs"
      FROM (SELECT * FROM updated UNION ALL SELECT * FROM inserted) AS taken
    `

    if (taken.length > 0) {
      const windowStart = new Date(taken[0].windowStartMs)
      return {
        outcome: {
          allowed: true,
          remaining: Math.max(0, limit - taken[0].count),
          resetAt: new Date(windowStart.getTime() + windowMs),
        },
        windowStart,
      }
    }

    // No slot taken. That is a denial only if a live counter is at its limit.
    const current = await db.rateLimit.findUnique({
      where: { identifier_endpoint: { identifier, endpoint } },
      select: { count: true, windowStart: true },
    })
    const windowEndsAt = current ? current.windowStart.getTime() + windowMs : 0
    if (current && current.count >= limit && windowEndsAt > Date.now()) {
      return {
        outcome: { allowed: false, remaining: 0, resetAt: new Date(windowEndsAt) },
        windowStart: current.windowStart,
      }
    }
  }

  // Could not take a slot in three passes, which needs the counter to change
  // under us every time: deny rather than let the request through uncounted.
  const now = new Date()
  return {
    outcome: { allowed: false, remaining: 0, resetAt: new Date(now.getTime() + windowMs) },
    windowStart: now,
  }
}

/**
 * Delete counters whose window has passed. Each counter is judged by its own
 * endpoint's window, so a short-window endpoint cannot erase the counters of a
 * long-window one. Counters for endpoints that no longer exist go once they are
 * older than the longest window.
 *
 * Expired counters are harmless (the next request restarts them); this only
 * keeps the table small. Returns the number of rows deleted.
 *
 * The table also holds the record of each used undo token
 * (`@/lib/undo-token-store`), whose `windowStart` is the time the token
 * expires, and the record of each signed-out session
 * (`@/lib/session-revocation`), kept the same way. Those must stay until
 * then, and go afterwards.
 */
export async function cleanupExpiredRateLimits(): Promise<number> {
  const now = Date.now()
  const endpointsByWindow = new Map<number, string[]>()
  for (const [endpoint, { windowMs }] of Object.entries(RATE_LIMITS)) {
    endpointsByWindow.set(windowMs, [...(endpointsByWindow.get(windowMs) ?? []), endpoint])
  }
  const longestWindowMs = Math.max(...endpointsByWindow.keys())

  const result = await db.rateLimit.deleteMany({
    where: {
      OR: [
        ...[...endpointsByWindow].map(([windowMs, endpoints]) => ({
          endpoint: { in: endpoints },
          windowStart: { lte: new Date(now - windowMs) },
        })),
        {
          endpoint: {
            notIn: [
              ...Object.keys(RATE_LIMITS),
              USED_UNDO_TOKEN_ENDPOINT,
              REVOKED_SESSION_ENDPOINT,
            ],
          },
          windowStart: { lte: new Date(now - longestWindowMs) },
        },
        // A used undo token, once the token itself has expired
        { endpoint: USED_UNDO_TOKEN_ENDPOINT, windowStart: { lte: new Date(now) } },
        // A signed-out session, once every copy of its cookie has expired
        { endpoint: REVOKED_SESSION_ENDPOINT, windowStart: { lte: new Date(now) } },
      ],
    },
  })
  return result.count
}

async function cleanupIfDue(): Promise<void> {
  const now = Date.now()
  if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return
  lastCleanupAt = now
  try {
    await cleanupExpiredRateLimits()
  } catch (error) {
    // Housekeeping only: never fail the request that happened to trigger it.
    logger.warn('Failed to clean up expired rate limits', error)
  }
}

/**
 * Remove a rate limit counter altogether.
 * Called after a successful sign-in to forget that user's earlier failures.
 */
export async function clearRateLimit(
  identifier: string,
  endpoint: RateLimitEndpoint,
): Promise<void> {
  await db.rateLimit.deleteMany({
    where: { identifier, endpoint },
  })
}

/**
 * Simple string hash for fingerprinting
 */
function hashString(str: string): string {
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i)
    hash |= 0 // Convert to 32-bit integer
  }
  return hash.toString(16)
}

/**
 * Get client IP from request headers
 * Only trusts proxy headers if TRUST_PROXY environment variable is set to 'true'
 */
export function getClientIp(request: Request): string {
  // Only trust proxy headers if explicitly configured
  const trustProxy = process.env.TRUST_PROXY === 'true'

  if (trustProxy) {
    const forwarded = request.headers.get('x-forwarded-for')
    if (forwarded) {
      return forwarded.split(',')[0].trim()
    }

    const realIp = request.headers.get('x-real-ip')
    if (realIp) {
      return realIp
    }
  }

  // Fallback: use combination of multiple headers for fingerprint
  // This is harder to spoof than just user-agent + accept-language
  const userAgent = request.headers.get('user-agent') || ''
  const acceptLang = request.headers.get('accept-language') || ''
  const acceptEncoding = request.headers.get('accept-encoding') || ''
  const connection = request.headers.get('connection') || ''
  const secFetchDest = request.headers.get('sec-fetch-dest') || ''
  const secFetchMode = request.headers.get('sec-fetch-mode') || ''
  const secFetchSite = request.headers.get('sec-fetch-site') || ''

  // Combine multiple fingerprint signals
  const fingerprint = [
    userAgent,
    acceptLang,
    acceptEncoding,
    connection,
    secFetchDest,
    secFetchMode,
    secFetchSite,
  ].join('|')

  return `fingerprint:${hashString(fingerprint)}`
}
