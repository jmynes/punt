/**
 * Keeping the proxy from issuing session cookies.
 *
 * Auth.js re-encodes the session token and sets it again on every response it
 * wraps. In the proxy (src/proxy.ts) that happens without a look at the
 * database: the proxy only knows that the cookie decodes. Two things followed:
 *
 * - A session the server has rejected (password changed, account disabled,
 *   two-factor authentication switched on elsewhere) was handed back to the
 *   browser, with a fresh expiry, on every request it made.
 * - A request that was already on its way when the session was renewed (2FA
 *   switched on or off: see session-renewal.ts) came back with the OLD token
 *   in its Set-Cookie. If that response arrived after the renewal's, it
 *   replaced the renewed cookie, and the browser that made the change was
 *   signed out by its next request.
 *
 * So the proxy reads the session and never writes it. The cookie is issued
 * where the database is consulted: sign-in, GET /api/auth/session (which the
 * app calls on every page load and when a tab regains focus, so the 30-day
 * expiry still moves along with use) and the server-side renewal.
 *
 * A cookie being cleared (one that does not decode) is let through.
 */

/** `authjs.session-token`, its `__Secure-`/`__Host-` forms and its chunks (`.0`, `.1`, ...). */
const SESSION_COOKIE = /^(?:__Secure-|__Host-)?authjs\.session-token(?:\.\d+)?=([^;]*)/

/** Whether a Set-Cookie line sets (not clears) the session token. */
export function issuesSessionCookie(setCookie: string): boolean {
  const match = SESSION_COOKIE.exec(setCookie.trimStart())
  return match !== null && match[1] !== ''
}

/**
 * Remove the Set-Cookie headers that issue a session token from a response the
 * proxy is about to return. Every other header, and every other cookie, stays.
 */
export function withoutIssuedSessionCookie(response: Response): Response {
  const cookies = response.headers.getSetCookie()
  if (!cookies.some(issuesSessionCookie)) return response

  response.headers.delete('set-cookie')
  for (const cookie of cookies) {
    if (!issuesSessionCookie(cookie)) response.headers.append('set-cookie', cookie)
  }
  return response
}
