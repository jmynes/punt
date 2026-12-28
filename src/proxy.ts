import NextAuth from 'next-auth'
import { authConfig } from '@/lib/auth.config'

const { auth: proxy } = NextAuth(authConfig)

export { proxy }

export const config = {
  // Match all routes except static files, _next, and uploads.
  // /uploads/ is not public: next.config.ts rewrites it to the route handler
  // in src/app/api/uploads/, which checks the session or API key itself and
  // answers 401/404. It is kept out of the proxy so that a signed-out request
  // for an embedded image gets that status and not a redirect to /login.
  // The root path '/' needs to be explicit since the regex doesn't match empty paths
  matcher: ['/', '/((?!_next/static|_next/image|favicon.ico|uploads/).*)'],
}
