import type { NextFetchEvent, NextRequest } from 'next/server'
import NextAuth from 'next-auth'
import { authConfig } from '@/lib/auth.config'
import { withoutIssuedSessionCookie } from '@/lib/proxy-session-cookie'

const { auth } = NextAuth(authConfig)

type AuthProxy = (request: NextRequest, event: NextFetchEvent) => Promise<Response>

/**
 * Route protection (see the `authorized` callback in auth.config.ts).
 *
 * Auth.js would also set the session cookie again on every response. The proxy
 * cannot tell whether the server still accepts that session, so it does not
 * issue it: see proxy-session-cookie.ts.
 */
export async function proxy(request: NextRequest, event: NextFetchEvent): Promise<Response> {
  const response = await (auth as unknown as AuthProxy)(request, event)
  return withoutIssuedSessionCookie(response)
}

export const config = {
  // Match all routes except static files, _next, and uploads
  // The root path '/' needs to be explicit since the regex doesn't match empty paths
  matcher: ['/', '/((?!_next/static|_next/image|favicon.ico|uploads/).*)'],
}
