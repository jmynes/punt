import type { NextRequest } from 'next/server'
import { handlers } from '@/lib/auth'
import { expiredReauthGrantCookies } from '@/lib/reauth'

export const GET = handlers.GET

/**
 * Auth.js handles every POST. Signing out also removes any re-auth grant from
 * the browser (see reauth.ts): a grant must not outlive the session it was
 * issued to.
 */
export async function POST(request: NextRequest) {
  const response = await handlers.POST(request)
  if (!new URL(request.url).pathname.endsWith('/signout')) {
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
