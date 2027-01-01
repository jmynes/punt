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
 * app calls on every page load, when a tab regains focus and once an hour
 * while a tab is open, so the 30-day expiry still moves along with use) and
 * the server-side renewal. The session endpoint issues it only for a session
 * the server accepts: see `withoutRejectedSessionCookie` below.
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

/**
 * The answer of the session endpoint (GET or POST /api/auth/session), without
 * a session cookie when it says there is no session.
 *
 * Auth.js encodes whatever the jwt callback returned and sets it as the
 * cookie, a rejected token too (signed out, password changed, account
 * disabled: the answer then has no user). Two things are wrong with that
 * cookie. The browser does not need it: it is not a session. And the request
 * may have been under way while the session was renewed (two-factor switched
 * on or off: session-renewal.ts); its answer, arriving after the renewal's,
 * would put the rejected token over the renewed cookie and sign the browser
 * out of the session it just kept.
 *
 * So a session cookie is issued only together with a user. A cookie being
 * cleared is let through, and so is every other cookie.
 */
export async function withoutRejectedSessionCookie(response: Response): Promise<Response> {
  const cookies = response.headers.getSetCookie()
  if (!cookies.some(issuesSessionCookie)) return response

  let session: { user?: unknown } | null
  try {
    session = await response.clone().json()
  } catch {
    // Not the session answer this is for
    return response
  }
  if (session?.user) return response

  const headers = new Headers(response.headers)
  headers.delete('set-cookie')
  for (const cookie of cookies) {
    if (!issuesSessionCookie(cookie)) headers.append('set-cookie', cookie)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
