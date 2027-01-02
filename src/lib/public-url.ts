/**
 * The address people reach this deployment at, for links that leave the app
 * (emails, social metadata). Set by the operator: a request's Host header is
 * chosen by the client and must never end up in an email.
 */

import { logger } from '@/lib/logger'

const LOCAL_ORIGIN = 'http://localhost:3000'

/**
 * Scheme and host of the first of AUTH_URL, NEXTAUTH_URL and
 * NEXT_PUBLIC_APP_URL that is set; an empty value counts as not set.
 *
 * Only the origin is used. AUTH_URL may carry a path (Auth.js reads its own
 * base path from it, e.g. `/api/auth`), and a path that repeats the base path
 * must not appear twice: where the app lives below the origin is
 * NEXT_PUBLIC_BASE_PATH alone.
 */
export function configuredOrigin(): string | undefined {
  // Written out, not read by name: Next.js replaces
  // `process.env.NEXT_PUBLIC_...` by its value at build time
  const candidates = [
    ['AUTH_URL', process.env.AUTH_URL],
    ['NEXTAUTH_URL', process.env.NEXTAUTH_URL],
    ['NEXT_PUBLIC_APP_URL', process.env.NEXT_PUBLIC_APP_URL],
  ] as const

  for (const [name, value] of candidates) {
    const text = value?.trim()
    if (!text) continue
    if (/^https?:\/\//i.test(text) && URL.canParse(text)) return new URL(text).origin
    logger.warn(`${name} is ignored: it is not a URL that starts with http:// or https://`)
  }
  return undefined
}

/** The public address of the app, base path included, without a trailing slash. */
export function getPublicUrl(): string {
  return `${configuredOrigin() ?? LOCAL_ORIGIN}${process.env.NEXT_PUBLIC_BASE_PATH ?? ''}`
}
