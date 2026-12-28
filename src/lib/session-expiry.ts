/**
 * Client-side handling of a rejected session.
 *
 * A session can stop being valid while a tab is open: the account is disabled
 * or deleted, or the password is changed elsewhere. The proxy only checks that
 * the JWT cookie is well-formed, so pages keep rendering while every API call
 * answers 401. This module is the one place that turns that state into
 * "sign out and go to the login page":
 *
 *   - `handleUnauthorizedResponse()` is registered as the `apiFetch` 401
 *     listener (see `SessionExpiryGuard` in providers.tsx).
 *   - `signOutToLogin()` is called directly when the server announces the
 *     rejection over SSE (see `useRealtimeUsers`), and
 *     `signOutIfSessionRejected()` when the announcement may not be about this
 *     browser's session (two-factor switched on or off in another one).
 *
 * `logOut()` is the user-initiated counterpart ("Log out" in the header). Both
 * drop the project data cached in this browser (see `project-cache.ts`).
 *
 * Client-only: imports `next-auth/react`.
 */

import { signOut } from 'next-auth/react'
import { basePath, withBasePath } from '@/lib/base-path'
import { isDemoMode } from '@/lib/demo'
import { clearProjectCaches } from '@/lib/project-cache'

/**
 * Pages that are reachable without a session (keep in sync with the
 * `authorized` callback in `auth.config.ts`). A 401 seen while on one of them
 * never redirects, so the login page cannot loop.
 */
const PUBLIC_PAGES = [
  '/login',
  '/register',
  '/forgot-password',
  '/reset-password',
  '/verify-email',
  '/setup',
  '/invite',
]

/**
 * 401s from these endpoints mean "bad credentials" (login, 2FA, password
 * re-entry), not "your session is gone".
 */
const AUTH_API_PREFIX = '/api/auth/'

/** Navigation seam so tests can observe redirects (jsdom cannot navigate). */
export const navigation = {
  assign(url: string) {
    window.location.href = url
  },
}

/** Current location relative to the app (basePath stripped). */
function currentAppLocation(): { pathname: string; search: string } {
  const { pathname, search } = window.location
  const stripped =
    basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))
      ? pathname.slice(basePath.length) || '/'
      : pathname
  return { pathname: stripped, search }
}

function isPublicPage(pathname: string): boolean {
  return PUBLIC_PAGES.some((page) => pathname === page || pathname.startsWith(`${page}/`))
}

/** True when there is a tab to redirect and it is not already on a public page. */
function canRedirect(): boolean {
  if (typeof window === 'undefined' || isDemoMode()) return false
  return !isPublicPage(currentAppLocation().pathname)
}

let signOutInFlight: Promise<void> | null = null
let sessionCheckInFlight: Promise<void> | null = null

async function performSignOutToLogin(): Promise<void> {
  const { pathname, search } = currentAppLocation()
  try {
    // Clear the session cookie first: with it still set, the proxy would send
    // the login page straight back to the app.
    await signOut({ redirect: false })
  } catch {
    return
  }
  // The tickets cached in localStorage belonged to the session that just ended
  clearProjectCaches()
  navigation.assign(
    withBasePath(`/login?callbackUrl=${encodeURIComponent(`${pathname}${search}`)}`),
  )
}

/**
 * Sign out and land on the login page, remembering the current page as
 * `callbackUrl`. No-op in demo mode and on public pages. Concurrent calls
 * share one sign-out.
 */
export function signOutToLogin(): Promise<void> {
  if (!canRedirect()) return Promise.resolve()
  signOutInFlight ??= performSignOutToLogin().finally(() => {
    signOutInFlight = null
  })
  return signOutInFlight
}

/**
 * Sign out because the user asked to ("Log out"): end the session, drop the
 * project data cached in this browser and go to the login page.
 */
export async function logOut(): Promise<void> {
  await signOut({ redirect: false })
  clearProjectCaches()
  navigation.assign(withBasePath('/login'))
}

/**
 * Ask NextAuth whether this browser still has a session. Returns false when
 * that cannot be determined (network error, server error): an unreachable
 * server must not sign anybody out.
 */
async function isSessionRejected(): Promise<boolean> {
  try {
    const res = await fetch(withBasePath('/api/auth/session'), { cache: 'no-store' })
    if (!res.ok) return false
    const session = (await res.json()) as { user?: unknown } | null
    return !session?.user
  } catch {
    return false
  }
}

/**
 * Ask the server whether this browser's session is still accepted, and leave
 * for the login page only if it is not. Concurrent calls share one check.
 *
 * For a notice that some of the user's sessions were signed out but not
 * necessarily this one: switching two-factor authentication on or off keeps
 * the session that did it, and every tab of that browser shares its cookie.
 */
export function signOutIfSessionRejected(): Promise<void> {
  if (!canRedirect()) return Promise.resolve()
  sessionCheckInFlight ??= (async () => {
    if (await isSessionRejected()) {
      await signOutToLogin()
    }
  })().finally(() => {
    sessionCheckInFlight = null
  })
  return sessionCheckInFlight
}

/**
 * React to a 401 from an API call (`requestPath` is app-relative).
 *
 * A 401 alone is not proof of a dead session: the password-confirmation
 * dialogs (change password, delete project, ...) answer 401 for a wrong
 * password while the session is fine. So the session is verified first, and
 * only a rejected one leads to sign-out + redirect to
 * `/login?callbackUrl=<current page>`.
 *
 * Does nothing for the auth endpoints themselves, in demo mode, or on public
 * pages. Concurrent 401s share one check.
 */
export function handleUnauthorizedResponse(requestPath: string): Promise<void> {
  if (requestPath.startsWith(AUTH_API_PREFIX)) return Promise.resolve()
  return signOutIfSessionRejected()
}
