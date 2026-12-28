/**
 * The fallback for API paths no route handles.
 *
 * Without it, a request for an unknown /api/... path fell through to the
 * app's catch-all page and was answered "200 text/html" (the page that sends
 * a browser back to the dashboard): a client that mistyped a path, or called
 * an endpoint that was removed, got a success with a page in it.
 *
 * Which requests reach this handler is decided by the router and the proxy and
 * is checked against a running server (see the PR): a path with a route of its
 * own never does, nor does a request without a session, which the proxy
 * answers with 401 before any route runs.
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as route from '../route'

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const

const request = (method: string, path = '/api/projects/PUNT/no-such-thing') =>
  new Request(`http://localhost:3000${path}`, {
    method,
    ...(method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS'
      ? { body: JSON.stringify({ any: 'thing' }), headers: { 'Content-Type': 'application/json' } }
      : {}),
  })

const HANDLERS: Record<(typeof METHODS)[number], unknown> = {
  GET: route.GET,
  HEAD: route.HEAD,
  POST: route.POST,
  PUT: route.PUT,
  PATCH: route.PATCH,
  DELETE: route.DELETE,
  OPTIONS: route.OPTIONS,
}

/** Call a handler as the router does: with the request. */
const handle = (method: (typeof METHODS)[number], path?: string): Promise<Response> | Response =>
  (HANDLERS[method] as (request: Request) => Response)(request(method, path))

describe('an API path that no route handles', () => {
  it.each(METHODS)('answers %s with 404 and a JSON error', async (method) => {
    const response = await handle(method)

    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(response.headers.get('cache-control')).toBe('no-store')
    if (method === 'HEAD') {
      expect(await response.text()).toBe('')
    } else {
      expect(await response.json()).toEqual({ error: 'Not found' })
    }
  })

  it('handles every method a route can, so none falls through to a page', () => {
    expect(Object.keys(route).sort()).toEqual([...METHODS].sort())
  })

  it('repeats nothing from the request in its answer', async () => {
    const response = await handle('GET', '/api/%3Cscript%3Ealert(1)%3C/script%3E?x=<b>')

    expect(await response.text()).toBe('{"error":"Not found"}')
  })
})

describe('where the fallback sits', () => {
  const api = join(process.cwd(), 'src', 'app', 'api')

  it('is the only catch-all directly under /api, next to the routes it must not shadow', () => {
    const entries = readdirSync(api)

    // A catch-all only gets what no sibling matches: these keep their own routes
    expect(entries).toEqual(expect.arrayContaining(['auth', 'webhooks', 'projects', 'upload']))
    expect(entries.filter((entry) => entry.startsWith('['))).toEqual(['[...path]'])
    // /api/auth/* stays with the sign-in handler, unknown paths included
    expect(existsSync(join(api, 'auth', '[...nextauth]', 'route.ts'))).toBe(true)
  })
})
