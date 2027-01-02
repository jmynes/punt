/**
 * Base path utility for subpath deployments.
 *
 * When NEXT_PUBLIC_BASE_PATH is set (e.g., "/punt"), the app can be served
 * under that subpath. This module provides helpers to prepend the basePath
 * to URLs that are not automatically handled by Next.js (fetch, EventSource,
 * window.location assignments, etc.).
 *
 * Next.js automatically handles basePath for:
 *   - <Link> component hrefs
 *   - router.push() / router.replace()
 *   - redirect() from next/navigation
 *   - next/image src
 *
 * You must use these helpers for:
 *   - fetch() calls to API routes
 *   - new EventSource() URLs
 *   - window.location.href assignments
 *   - new URL() with path-only first argument
 */

import { isDemoMode } from '@/lib/demo/demo-config'
import { HttpError } from '@/lib/http-error'

/**
 * The configured base path, or empty string if none.
 * Reads from the NEXT_PUBLIC_BASE_PATH environment variable at build time.
 */
export const basePath: string = process.env.NEXT_PUBLIC_BASE_PATH ?? ''

/**
 * Prepend the basePath to a path string.
 * If no basePath is configured, returns the path unchanged.
 *
 * @example
 * // With NEXT_PUBLIC_BASE_PATH="/punt"
 * withBasePath('/api/projects') // => "/punt/api/projects"
 * withBasePath('/login')        // => "/punt/login"
 *
 * // Without basePath
 * withBasePath('/api/projects') // => "/api/projects"
 */
export function withBasePath(path: string): string {
  if (!basePath) return path
  return `${basePath}${path}`
}

/**
 * Prepend the basePath to a URL stored in the database (e.g., avatar or logo URLs).
 * Returns undefined if the input is null/undefined (for optional image sources).
 *
 * @example
 * // With NEXT_PUBLIC_BASE_PATH="/punt"
 * assetUrl('/uploads/avatars/foo.webp') // => "/punt/uploads/avatars/foo.webp"
 * assetUrl(null)                         // => undefined
 * assetUrl(undefined)                    // => undefined
 */
export function assetUrl(path: string | null | undefined): string | undefined {
  if (!path) return undefined
  return withBasePath(path)
}

/**
 * Called with the app-relative path (no basePath, no query string) of a
 * same-origin request that was answered with 401.
 */
export type UnauthorizedListener = (requestPath: string) => void

let unauthorizedListener: UnauthorizedListener | null = null

/**
 * Register the single listener that is told about 401 responses seen by
 * `apiFetch`. The app registers `handleUnauthorizedResponse` from
 * `@/lib/session-expiry` (see `SessionExpiryGuard` in providers.tsx); pass
 * `null` to remove it. Kept as a registration so this module stays free of
 * client-only imports (it is also loaded by server code).
 */
export function setUnauthorizedListener(listener: UnauthorizedListener | null): void {
  unauthorizedListener = listener
}

/**
 * App-relative path of a request, or null when it targets another origin
 * (or cannot be resolved, e.g. on the server).
 */
function getAppRelativePath(input: string | URL | Request): string | null {
  if (typeof window === 'undefined') return null
  try {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(href, window.location.origin)
    if (url.origin !== window.location.origin) return null
    const { pathname } = url
    if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
      return pathname.slice(basePath.length) || '/'
    }
    return pathname
  } catch {
    return null
  }
}

function reportUnauthorized(target: string | URL | Request): void {
  if (!unauthorizedListener) return
  try {
    const requestPath = getAppRelativePath(target)
    if (requestPath !== null) unauthorizedListener(requestPath)
  } catch {
    // Reporting must never break the request that triggered it
  }
}

/** What the user is told when something demo mode does not serve is used anyway. */
export const NOT_IN_DEMO_MODE = 'This is not available in demo mode'

/**
 * Demo mode has no server data: a request to the app's own API can only fail,
 * or reach a server that knows nothing of what is on the screen. Everything
 * the demo offers is served from the browser (`DemoDataProvider`), so a
 * request that gets here is a missing demo branch. It is refused before it is
 * sent, and named in the console so that it is noticed.
 *
 * The status is a 4xx that repeating cannot change: queries are not retried
 * and undo entries are not kept for another try.
 */
function refuseInDemoMode(target: string | URL | Request, init?: RequestInit): void {
  if (!isDemoMode()) return
  const path = getAppRelativePath(target)
  if (path === null || !path.startsWith('/api/')) return
  const method = init?.method ?? (target instanceof Request ? target.method : 'GET')
  console.error(
    `Demo mode must not call the API: ${method} ${path} was not sent. Serve it from DemoDataProvider, or do not offer it.`,
  )
  throw new HttpError(403, NOT_IN_DEMO_MODE)
}

/**
 * Fetch wrapper that automatically prepends basePath to relative URLs.
 * Use this instead of `fetch()` for API calls with path-only URLs.
 *
 * Absolute URLs (starting with http:// or https://) are passed through unchanged.
 *
 * A 401 from a same-origin request is reported to the listener registered with
 * `setUnauthorizedListener` (which signs the user out when the session really
 * is gone). The response is returned to the caller unchanged either way.
 *
 * In demo mode a request to the app's own API is not sent: the call rejects
 * (see `refuseInDemoMode`).
 *
 * @example
 * apiFetch('/api/projects')           // => fetch('/punt/api/projects')
 * apiFetch('https://example.com/api') // => fetch('https://example.com/api')
 */
export async function apiFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const target = typeof input === 'string' && input.startsWith('/') ? withBasePath(input) : input
  refuseInDemoMode(target, init)
  const response = await fetch(target, init)
  if (response.status === 401) reportUnauthorized(target)
  return response
}
