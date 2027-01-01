import type { NextRequest } from 'next/server'
import { handlers } from '@/lib/auth'
import { withoutRejectedSessionCookie } from '@/lib/proxy-session-cookie'
import { expiredReauthGrantCookies } from '@/lib/reauth'

/** The last segment of the Auth.js action a request is for (`session`, `signout`, ...). */
function isAction(request: NextRequest, action: string): boolean {
  return new URL(request.url).pathname.endsWith(`/${action}`)
}

/**
 * Auth.js handles every GET. The session endpoint issues the session cookie
 * only for a session the server accepts (see proxy-session-cookie.ts).
 */
export async function GET(request: NextRequest) {
  const response = await handlers.GET(request)
  return isAction(request, 'session') ? withoutRejectedSessionCookie(response) : response
}

/**
 * Auth.js handles every POST. Signing out also removes any re-auth grant from
 * the browser (see reauth.ts): a grant must not outlive the session it was
 * issued to. (On the server the session is recorded as signed out by the
 * `signOut` event in auth.ts, which ends the grant for a copy of the cookies
 * too.)
 */
export async function POST(request: NextRequest) {
  const response = await handlers.POST(request)
  if (isAction(request, 'session')) {
    return withoutRejectedSessionCookie(response)
  }
  if (!isAction(request, 'signout')) {
    return response
  }

  const headers = new Headers(response.headers)
  for (const cookie of expiredReauthGrantCookies()) {
    headers.append('Set-Cookie', cookie)
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}
