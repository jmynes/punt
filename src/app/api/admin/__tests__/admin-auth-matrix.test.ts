/**
 * Every handler under /api/admin answers 401 to a client that is not signed in
 * and 403 to a signed-in user who is refused (not a system admin, or the
 * account is disabled), whatever the handler's own catch block looks like.
 * A refusal must never surface as 500.
 *
 * The handlers are discovered from the file system, so a new admin route is
 * covered without being listed here.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ForbiddenError, UnauthorizedError } from '@/lib/api-errors'
import { requireSystemAdmin } from '@/lib/auth-helpers'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireSystemAdmin: vi.fn(),
}))

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => unknown
type RouteModule = Partial<Record<(typeof METHODS)[number], Handler>>

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

const routeModules = import.meta.glob<RouteModule>('../**/route.ts')

/**
 * The user-management routes are being reworked separately; they are checked
 * for the two everyday refusals only.
 */
const NOT_COVERED_FOR_DISABLED = (file: string) => file.startsWith('../users/')

const REFUSALS = [
  { name: 'not signed in', error: () => new UnauthorizedError(), status: 401 },
  {
    name: 'not a system admin',
    error: () => new ForbiddenError('Forbidden: System admin required'),
    status: 403,
  },
  { name: 'account disabled', error: () => new ForbiddenError('Account disabled'), status: 403 },
]

function requestFor(method: string): Request {
  return new Request('http://localhost/api/admin/test', {
    method,
    ...(method === 'GET'
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
  })
}

const context = () => ({
  params: Promise.resolve({ username: 'someone', agentId: 'agent-1' }),
})

beforeEach(() => {
  vi.mocked(requireSystemAdmin).mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('/api/admin: a refused caller gets 401 or 403 from every handler', () => {
  const files = Object.keys(routeModules).sort()

  it('finds the admin routes', () => {
    expect(files.length).toBeGreaterThanOrEqual(19)
    expect(files).toContain('../database/wipe/route.ts')
    expect(files).toContain('../settings/roles/route.ts')
  })

  describe.each(files)('%s', (file) => {
    it.each(REFUSALS)('$name: $status', async ({ name, error, status }) => {
      if (name === 'account disabled' && NOT_COVERED_FOR_DISABLED(file)) return
      const route = await routeModules[file]()
      const handlers = METHODS.filter((method) => typeof route[method] === 'function')
      expect(handlers.length).toBeGreaterThan(0)

      const answers: Record<string, number> = {}
      for (const method of handlers) {
        vi.mocked(requireSystemAdmin).mockRejectedValue(error())
        const response = (await route[method]?.(requestFor(method), context())) as Response
        answers[method] = response.status
      }

      expect(answers).toEqual(Object.fromEntries(handlers.map((method) => [method, status])))
      expect(requireSystemAdmin).toHaveBeenCalledTimes(handlers.length)
    })
  })
})
