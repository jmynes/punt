/**
 * The real proxy (src/proxy.ts: Auth.js wrapped around the `authorized`
 * callback), called with real requests. No cookie means no session.
 *
 * A response that lets the request through carries `x-middleware-next: 1`
 * (NextResponse.next()); anything else is the proxy answering by itself.
 */

import { NextRequest } from 'next/server'
import { encode } from 'next-auth/jwt'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { issuesSessionCookie, withoutIssuedSessionCookie } from '@/lib/proxy-session-cookie'

type Proxy = (request: NextRequest) => Promise<Response>
const SECRET = 'proxy-test-secret-proxy-test-secret'
const SESSION_COOKIE = 'authjs.session-token'
let proxy: Proxy

beforeAll(async () => {
  vi.stubEnv('AUTH_SECRET', SECRET)
  vi.stubEnv('AUTH_TRUST_HOST', 'true')
  vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'false')
  vi.stubEnv('NEXT_PUBLIC_BASE_PATH', '')
  vi.resetModules()
  const module = await import('@/proxy')
  proxy = module.proxy as unknown as Proxy
})

function request(path: string, init?: { method?: string; headers?: Record<string, string> }) {
  return new NextRequest(`http://localhost:3000${path}`, init)
}

function passedThrough(response: Response) {
  return response.headers.get('x-middleware-next') === '1'
}

describe('proxy', () => {
  it('answers an unauthenticated API request with 401 JSON', async () => {
    const response = await proxy(request('/api/me'))

    expect(passedThrough(response)).toBe(false)
    expect(response.status).toBe(401)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })

  it('answers 401 whatever the method', async () => {
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      const response = await proxy(request('/api/projects/PUNT/tickets', { method }))
      expect(response.status).toBe(401)
    }
  })

  it('redirects an unauthenticated page request to the login page', async () => {
    const response = await proxy(request('/projects/PUNT/backlog?ticket=PUNT-1'))

    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('location') as string)
    expect(location.pathname).toBe('/login')
    expect(location.searchParams.get('callbackUrl')).toBe('/projects/PUNT/backlog?ticket=PUNT-1')
  })

  it.each([
    '/api/auth/session',
    '/api/auth/check-2fa',
    '/api/auth/register',
    '/api/branding',
    '/api/webhooks/github',
    '/login',
    '/register',
    '/invite/abc123',
  ])('lets %s through without a session', async (path) => {
    const response = await proxy(request(path))

    expect(passedThrough(response)).toBe(true)
    expect(response.status).toBe(200)
  })

  it('lets a request with X-MCP-API-Key through to the route handler', async () => {
    const response = await proxy(
      request('/api/projects/PUNT/tickets', {
        headers: { 'X-MCP-API-Key': `mcp_${'a'.repeat(64)}` },
      }),
    )

    expect(passedThrough(response)).toBe(true)
    expect(response.status).toBe(200)
  })

  it('lets a request with X-API-Key (git hooks) through to the route handler', async () => {
    const response = await proxy(
      request('/api/integrations/git-hook', {
        method: 'POST',
        headers: { 'X-API-Key': `mcp_${'a'.repeat(64)}` },
      }),
    )

    expect(passedThrough(response)).toBe(true)
  })
  describe('uploaded files', () => {
    it('are not matched by the proxy: the route handler answers 401/404 itself', async () => {
      const { config } = await import('@/proxy')
      const matchers = config.matcher.map((pattern) => new RegExp(`^${pattern}$`))
      const matched = (path: string) => matchers.some((matcher) => matcher.test(path))

      // Matched, the proxy would redirect a signed-out <img> request to /login
      expect(matched('/uploads/shot-1700000000000-aaaaaa.png')).toBe(false)
      expect(matched('/uploads/avatars/a.webp')).toBe(false)
      // The control: ordinary pages and API routes are matched
      expect(matched('/projects/PUNT/board')).toBe(true)
      expect(matched('/api/uploads/shot-1700000000000-aaaaaa.png')).toBe(true)
    })

    it('are never answered with a redirect when the handler is addressed directly', async () => {
      const response = await proxy(request('/api/uploads/shot-1700000000000-aaaaaa.png'))

      expect(response.status).toBe(401)
      expect(response.headers.get('location')).toBeNull()
    })
  })
})

/**
 * The proxy only knows that a session cookie decodes: it cannot see whether the
 * server still accepts it. It must therefore never hand the cookie back
 * (PUNT-465): Auth.js would otherwise re-issue, with a fresh expiry, a session
 * the server has rejected, and the answer to a request that was under way while
 * the session was renewed would put the old token back over the new one.
 */
describe('proxy and the session cookie', () => {
  /** A session cookie as Auth.js issues it, for a session signed in at `signedInAt`. */
  async function sessionCookie(claims: Record<string, unknown> = {}) {
    const token = await encode({
      secret: SECRET,
      salt: SESSION_COOKIE,
      token: { id: 'u1', name: 'Ada', email: 'ada@example.com', signedInAt: 1, ...claims },
    })
    return `${SESSION_COOKIE}=${token}`
  }

  const sessionCookiesSet = (response: Response) =>
    response.headers.getSetCookie().filter((cookie) => cookie.startsWith(SESSION_COOKIE))

  /**
   * A request as a browser on http://localhost sends it. Auth.js takes the
   * origin from these headers; without them it assumes https, and looks for
   * the cookie under its `__Secure-` name.
   */
  const signedIn = (path: string, cookie: string) =>
    request(path, { headers: { cookie, host: 'localhost:3000', 'x-forwarded-proto': 'http' } })

  it.each([
    ['an API request', '/api/me'],
    ['a page', '/projects/PUNT/board'],
    ['the session endpoint, which issues the cookie itself', '/api/auth/session'],
  ])('reads the session for %s and does not issue it again', async (_, path) => {
    const response = await proxy(signedIn(path, await sessionCookie()))

    // The session was read: the request is let through as signed in
    expect(passedThrough(response)).toBe(true)
    expect(sessionCookiesSet(response)).toEqual([])
  })

  it('does not hand back a session the server has marked as rejected', async () => {
    const cookie = await sessionCookie({ id: undefined, invalidated: true })

    const response = await proxy(signedIn('/api/me', cookie))

    expect(sessionCookiesSet(response)).toEqual([])
  })

  describe('a cookie the server has marked as rejected is not a session', () => {
    const rejected = () => sessionCookie({ id: undefined, invalidated: true })

    it('sends a page request to the login page', async () => {
      const response = await proxy(signedIn('/projects/PUNT/board', await rejected()))

      expect(response.status).toBe(302)
      expect(new URL(response.headers.get('location') as string).pathname).toBe('/login')
    })

    it('answers an API request with 401', async () => {
      const response = await proxy(signedIn('/api/me', await rejected()))

      expect(response.status).toBe(401)
    })

    it('shows the login page instead of sending it back to the app', async () => {
      const response = await proxy(signedIn('/login', await rejected()))

      expect(passedThrough(response)).toBe(true)
    })
  })

  it('still redirects a signed-in user away from the login page, without a cookie', async () => {
    const response = await proxy(signedIn('/login', await sessionCookie()))

    expect(response.status).toBe(302)
    expect(new URL(response.headers.get('location') as string).pathname).toBe('/')
    expect(sessionCookiesSet(response)).toEqual([])
  })

  describe('the links that arrive by email (PUNT-501)', () => {
    const links = ['/verify-email?token=abc123', '/reset-password?token=abc123']

    it.each(links)('%s opens for a signed-in user', async (path) => {
      expect(passedThrough(await proxy(signedIn(path, await sessionCookie())))).toBe(true)
    })

    it.each(links)('%s opens without a session', async (path) => {
      expect(passedThrough(await proxy(request(path)))).toBe(true)
    })

    it.each([
      '/verify-email',
      '/verify-email?token=',
      '/reset-password',
      '/login?token=abc123',
      '/register?token=abc123',
      '/forgot-password?token=abc123',
      '/setup?token=abc123',
    ])('%s sends a signed-in user to the dashboard, without the query', async (path) => {
      const response = await proxy(signedIn(path, await sessionCookie()))

      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe('http://localhost:3000/')
    })
  })

  it('still clears a cookie that does not decode', async () => {
    const response = await proxy(signedIn('/projects/PUNT/board', `${SESSION_COOKIE}=not-a-token`))

    expect(response.status).toBe(302)
    const cleared = sessionCookiesSet(response)
    expect(cleared).toHaveLength(1)
    expect(cleared[0]).toMatch(/^authjs\.session-token=;/)
  })

  describe('withoutIssuedSessionCookie', () => {
    it('removes only the cookies that issue a session token', () => {
      const response = new Response(null, { headers: { 'x-middleware-next': '1' } })
      response.headers.append('set-cookie', 'authjs.session-token=abc; Path=/; HttpOnly')
      response.headers.append('set-cookie', '__Secure-authjs.session-token.0=abc; Path=/; Secure')
      response.headers.append('set-cookie', 'authjs.callback-url=http%3A%2F%2Fx; Path=/')
      response.headers.append('set-cookie', 'authjs.session-token=; Path=/; Max-Age=0')
      response.headers.append('set-cookie', 'punt.reauth.admin-users=x.y; Path=/; HttpOnly')

      const result = withoutIssuedSessionCookie(response)

      expect(result.headers.getSetCookie()).toEqual([
        'authjs.callback-url=http%3A%2F%2Fx; Path=/',
        'authjs.session-token=; Path=/; Max-Age=0',
        'punt.reauth.admin-users=x.y; Path=/; HttpOnly',
      ])
      expect(result.headers.get('x-middleware-next')).toBe('1')
    })

    it('leaves a response without such a cookie as it is', () => {
      const response = new Response(null, { headers: { 'set-cookie': 'other=1; Path=/' } })

      expect(withoutIssuedSessionCookie(response)).toBe(response)
      expect(response.headers.getSetCookie()).toEqual(['other=1; Path=/'])
    })

    it.each([
      ['authjs.session-token=abc; Path=/', true],
      ['__Secure-authjs.session-token=abc', true],
      ['__Host-authjs.session-token.3=abc', true],
      ['authjs.session-token=; Max-Age=0', false],
      ['authjs.session-token.0=; Max-Age=0', false],
      ['authjs.csrf-token=abc', false],
      ['my-authjs.session-token=abc', false],
      ['authjs.session-tokens=abc', false],
    ])('%s issues a session: %s', (cookie, expected) => {
      expect(issuesSessionCookie(cookie)).toBe(expected)
    })
  })
})
