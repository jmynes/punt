import type { NextRequest } from 'next/server'
import { handlers } from '@/lib/auth'
import { withoutRejectedSessionCookie } from '@/lib/proxy-session-cookie'
import { expiredReauthGrantCookies } from '@/lib/reauth'
import { sweepUploadsIfDue } from '@/lib/upload-sweep'

/** The last segment of the Auth.js action a request is for (`session`, `signout`, ...). */
function isAction(request: NextRequest, action: string): boolean {
  return new URL(request.url).pathname.endsWith(`/${action}`)
}

/**
 * Auth.js handles every GET. The session endpoint issues the session cookie
 * only for a session the server accepts (see proxy-session-cookie.ts).
 *
 * Every open tab asks for its session on load, on focus and hourly, which
 * makes this the place that keeps the cleanup of unreferenced uploads going.
 */
export async function GET(request: NextRequest) {
  const response = await handlers.GET(request)
  if (!isAction(request, 'session')) return response
  sweepUploadsIfDue()
  return withoutRejectedSessionCookie(response)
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
