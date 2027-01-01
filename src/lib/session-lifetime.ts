/**
 * How long a session lasts, and how often an open tab renews it.
 *
 * The session cookie is valid for SESSION_MAX_AGE_SECONDS from the moment it
 * was issued. It is issued at sign-in and again by every call of
 * /api/auth/session, and by nothing else (the proxy does not issue it: see
 * proxy-session-cookie.ts). The app calls that endpoint on page load, when a
 * tab regains focus, and every SESSION_REFETCH_INTERVAL_SECONDS while a tab is
 * open, so someone who keeps working in one tab without ever reloading it or
 * leaving it is not signed out in the middle of their work: the session ends
 * that long after the browser last had the app open.
 *
 * No imports: used by the server (auth.ts) and the client (providers.tsx).
 */

/** Lifetime of a session cookie from when it was issued: 30 days (the Auth.js default). */
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

/** How often an open tab asks for its session, which issues the cookie again: hourly. */
export const SESSION_REFETCH_INTERVAL_SECONDS = 60 * 60
