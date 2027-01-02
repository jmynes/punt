import type { NextAuthConfig } from 'next-auth'

// Check if demo mode is enabled (build-time check, safe for edge runtime)
const isDemoMode = process.env.NEXT_PUBLIC_DEMO_MODE === 'true'

// Base path for subpath deployments (e.g., "/punt")
const basePath = process.env.NEXT_PUBLIC_BASE_PATH ?? ''

/**
 * Auth configuration for proxy (route protection)
 * This config is used by proxy.ts (runs on Node.js runtime in Next.js 16+)
 * Kept separate from main auth.ts for cleaner separation of concerns
 *
 * What the `authorized` callback does with a request that has no session:
 *
 *   /api/auth/*, /api/branding, /api/webhooks/*   passed through (public)
 *   /api/* with an X-API-Key or X-MCP-API-Key     passed through; the route
 *                                                 handler validates the key
 *   any other /api/*                              401 {"error":"Unauthorized"}
 *   auth pages (/login, /register, ...), /invite  passed through
 *   any other page                                302 to /login?callbackUrl=...
 *
 * With a session, the auth pages redirect to the dashboard, except the links
 * that arrive by email (see `isEmailLink`).
 *
 * The session here is only "the cookie decodes": this config has no database
 * access. Route handlers do the real check (requireAuth in auth-helpers.ts).
 */
export const authConfig: NextAuthConfig = {
  pages: {
    signIn: '/login',
  },
  callbacks: {
    /**
     * For the proxy (auth.ts has its own): a token the server has marked as
     * rejected is not a session. Such a cookie is no longer issued (see
     * proxy-session-cookie.ts), but one issued earlier still decodes until it
     * expires, and with it the proxy would serve pages and send the login
     * page back to the app.
     */
    session({ session, token }) {
      if (token?.invalidated || !token?.id) {
        return { ...session, user: undefined } as unknown as typeof session
      }
      return session
    },
    authorized({ auth, request: { nextUrl, headers } }) {
      // Demo mode: allow all routes without authentication
      if (isDemoMode) {
        return true
      }

      // Get pathname, stripping basePath prefix if present
      // Next.js includes basePath in nextUrl.pathname, so we need to strip it for route matching
      const pathname =
        basePath && nextUrl.pathname.startsWith(basePath)
          ? nextUrl.pathname.slice(basePath.length) || '/'
          : nextUrl.pathname

      // Allow requests with API key header through to API routes
      // Accepts both X-API-Key (git hooks) and X-MCP-API-Key (MCP)
      // Actual key validation happens in getMcpUser() via database lookup
      if (pathname.startsWith('/api/')) {
        const apiKey = headers.get('X-API-Key') || headers.get('X-MCP-API-Key')
        if (apiKey) {
          return true
        }
      }

      const isLoggedIn = !!auth?.user
      const isOnAuthPage =
        pathname === '/login' ||
        pathname === '/register' ||
        pathname === '/forgot-password' ||
        pathname === '/reset-password' ||
        pathname === '/verify-email' ||
        pathname === '/setup'
      const isOnAuthApi = pathname.startsWith('/api/auth')
      const isOnInvite = pathname.startsWith('/invite')
      const isOnBrandingApi = pathname === '/api/branding'
      const isOnWebhooksApi = pathname.startsWith('/api/webhooks')

      // Allow auth API routes
      if (isOnAuthApi) {
        return true
      }

      // Allow public branding API (used by login page and header)
      if (isOnBrandingApi) {
        return true
      }

      // Allow webhooks API (authenticates via signature verification)
      if (isOnWebhooksApi) {
        return true
      }

      // Allow invite pages (users need to accept before logging in)
      if (isOnInvite) {
        return true
      }

      // A link from an email does what it says whoever is signed in: the token
      // in it names the account, not the session, and the API behind these
      // pages is public. Redirected, the link would do nothing and say nothing.
      const isEmailLink =
        (pathname === '/verify-email' || pathname === '/reset-password') &&
        !!nextUrl.searchParams.get('token')

      // Redirect logged-in users away from auth pages
      if (isLoggedIn && isOnAuthPage && !isEmailLink) {
        return Response.redirect(new URL(`${basePath}/`, nextUrl))
      }

      // Protect all other routes
      if (!isLoggedIn && !isOnAuthPage) {
        // API requests get a status the caller can act on. A redirect to the
        // login page would be followed by fetch() and arrive as "200 text/html".
        // (Requests with an API key header never get here: see above.)
        if (pathname.startsWith('/api/')) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Page requests are redirected to the login page
        const loginUrl = new URL(`${basePath}/login`, nextUrl)
        // Construct callbackUrl with pathname and query string
        // Use stripped pathname for callbackUrl to avoid double basePath after login
        const callbackUrl = nextUrl.search ? `${pathname}${nextUrl.search}` : pathname
        loginUrl.searchParams.set('callbackUrl', callbackUrl)
        return Response.redirect(loginUrl)
      }

      return true
    },
  },
  providers: [], // Providers are configured in auth.ts
}
