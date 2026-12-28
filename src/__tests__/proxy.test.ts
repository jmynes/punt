/**
 * The real proxy (src/proxy.ts: Auth.js wrapped around the `authorized`
 * callback), called with real requests. No cookie means no session.
 *
 * A response that lets the request through carries `x-middleware-next: 1`
 * (NextResponse.next()); anything else is the proxy answering by itself.
 */

import { NextRequest } from 'next/server'
import { beforeAll, describe, expect, it, vi } from 'vitest'

type Proxy = (request: NextRequest) => Promise<Response>
let proxy: Proxy

beforeAll(async () => {
  vi.stubEnv('AUTH_SECRET', 'proxy-test-secret-proxy-test-secret')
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
