/**
 * Every API handler answers a typed error from its auth helper with the status
 * that error carries (`src/lib/api-errors.ts`), never with 500.
 *
 * The auth helpers throw `UnauthorizedError` (401), `ForbiddenError` (403) and
 * `NotFoundError` (404). `handleApiError` maps any of them by its status. A
 * catch block written by hand maps only the messages its author thought of:
 * `ForbiddenError('Account disabled')` used to answer 500 from every route
 * that looked for a message starting with "Forbidden:".
 *
 * The handlers are discovered from the file system, so a new route is covered
 * without being listed here. For each exported handler, `requireAuth` and
 * `requireSystemAdmin` (the two helpers that identify the caller) are made to
 * throw each typed error in turn, and the answer must carry that error's
 * status. Nothing after the helper runs, and the database is not available:
 * a handler that reads it before it knows who is calling fails here too.
 *
 * Two lists below are the exceptions, and both are checked for staleness:
 *   - NO_AUTH_HELPER: routes that do not identify the caller with those
 *     helpers (public endpoints, endpoints with their own secret). They are
 *     not called; the test checks that their source does not use the helpers.
 *   - KNOWN_FAILURES: handlers that still answer 500 and are being reworked
 *     under another ticket. Remove an entry when its route is fixed: the test
 *     fails for an entry that is answered correctly.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, ForbiddenError, NotFoundError, UnauthorizedError } from '@/lib/api-errors'
import { requireAuth, requireSystemAdmin } from '@/lib/auth-helpers'

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => null),
  handlers: { GET: vi.fn(), POST: vi.fn() },
}))
// No handler may get as far as the database: the auth helper refuses first
vi.mock('@/lib/db', () => ({
  db: new Proxy(
    {},
    {
      get(_target, property) {
        throw new Error(`The database was used before the auth helper: db.${String(property)}`)
      },
    },
  ),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({ get: () => undefined, getAll: () => [] })),
}))

vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireAuth: vi.fn(),
  requireSystemAdmin: vi.fn(),
}))

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const
type Method = (typeof METHODS)[number]

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => unknown
type RouteModule = Partial<Record<Method, Handler>>

const routeModules = import.meta.glob<RouteModule>('../**/route.ts')

const TYPED_ERRORS = [
  { name: 'UnauthorizedError', error: () => new UnauthorizedError(), status: 401 },
  {
    name: "ForbiddenError('Account disabled')",
    error: () => new ForbiddenError('Account disabled'),
    status: 403,
  },
  {
    name: "ForbiddenError('Forbidden: System admin required')",
    error: () => new ForbiddenError('Forbidden: System admin required'),
    status: 403,
  },
  { name: "NotFoundError('Project')", error: () => new NotFoundError('Project'), status: 404 },
  // A typed error added later must be mapped as well: by its status, not its name
  { name: 'ApiError(409)', error: () => new ApiError(409, 'Conflict'), status: 409 },
]

/**
 * Routes that do not identify the caller with `requireAuth` or
 * `requireSystemAdmin`, and why.
 */
const NO_AUTH_HELPER: Record<string, string> = {
  '../[...path]/route.ts': 'answers 404 for a path that is not an endpoint, whoever asks',
  '../auth/[...nextauth]/route.ts': 'Auth.js sign-in, sign-out and session endpoints',
  '../auth/2fa/verify/route.ts': 'second step of sign-in: no session yet',
  '../auth/check-2fa/route.ts': 'first step of sign-in: no session yet',
  '../auth/forgot-password/route.ts': 'public',
  '../auth/register/route.ts': 'public',
  '../auth/reset-password/route.ts': 'public, authorised by the reset token',
  '../auth/setup/import/route.ts': 'first-run setup: only while there are no users',
  '../auth/setup/route.ts': 'first-run setup: only while there are no users',
  '../auth/verify-email/route.ts': 'public, authorised by the verification token',
  '../branding/route.ts': 'public (the login page shows the app name and logo)',
  '../integrations/git-hook/route.ts': 'authorised by the project webhook secret',
  '../users/[username]/route.ts': 'getCurrentUser(), which returns null and does not throw',
  '../uploads/[...path]/route.ts':
    'serves files: public ones to anyone, the rest by getCurrentUser() (401/404, no JSON errors)',
  '../webhooks/github/route.ts': 'authorised by the webhook signature',
}

// What the routes listed below do not map yet
const MESSAGE_MATCHING_ADMIN = [
  "ForbiddenError('Account disabled')",
  "NotFoundError('Project')",
  'ApiError(409)',
]
const MESSAGE_MATCHING_USER = [
  "ForbiddenError('Forbidden: System admin required')",
  "NotFoundError('Project')",
  'ApiError(409)',
]

/**
 * Handlers that answer 500 to some typed errors and are owned by another
 * ticket. "<METHOD> <file>": the typed errors it does not map. This list only
 * shrinks: do not add a route to it, route its errors through handleApiError.
 */
const KNOWN_FAILURES: Record<string, string[]> = {
  // PUNT-465 (user management rework): admin/users/**
  'GET ../admin/users/[username]/route.ts': MESSAGE_MATCHING_ADMIN,
  'PATCH ../admin/users/[username]/route.ts': MESSAGE_MATCHING_ADMIN,
  'DELETE ../admin/users/[username]/route.ts': MESSAGE_MATCHING_ADMIN,
  'GET ../admin/users/[username]/available-projects/route.ts': MESSAGE_MATCHING_ADMIN,
  // PUNT-463 (upload content checks): upload, avatar and logo routes
  'POST ../me/avatar/route.ts': MESSAGE_MATCHING_USER,
  'DELETE ../me/avatar/route.ts': MESSAGE_MATCHING_USER,
}

function requestFor(method: Method): Request {
  return new Request('http://localhost/api/test?projectId=p1&q=x', {
    method,
    ...(method === 'GET'
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) }),
  })
}

const context = () => ({
  params: Promise.resolve({
    projectId: 'TEST',
    ticketId: 'ticket-1',
    username: 'someone',
    agentId: 'agent-1',
    sessionId: 'session-1',
    memberId: 'member-1',
    roleId: 'role-1',
    labelId: 'label-1',
    columnId: 'column-1',
    sprintId: 'sprint-1',
    commentId: 'comment-1',
    attachmentId: 'attachment-1',
    linkId: 'link-1',
  }),
})

beforeEach(() => {
  vi.mocked(requireAuth).mockReset()
  vi.mocked(requireSystemAdmin).mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('a typed error from the auth helper is answered with its own status by every handler', () => {
  const files = Object.keys(routeModules).sort()

  it('finds the API routes', () => {
    expect(files.length).toBeGreaterThanOrEqual(100)
    expect(files).toContain('../me/route.ts')
    expect(files).toContain('../projects/[projectId]/tickets/[ticketId]/route.ts')
  })

  const authenticated = files.filter((file) => !(file in NO_AUTH_HELPER))
  // Every handler the loop below called
  const checked = new Set<string>()

  describe.each(authenticated)('%s', (file) => {
    it('maps every typed error', async () => {
      const route = await routeModules[file]()
      const handlers = METHODS.filter((method) => typeof route[method] === 'function')
      expect(handlers.length).toBeGreaterThan(0)

      const failures: string[] = []
      for (const method of handlers) {
        const key = `${method} ${file}`
        checked.add(key)
        for (const { name, error, status } of TYPED_ERRORS) {
          vi.mocked(requireAuth).mockReset().mockRejectedValue(error())
          vi.mocked(requireSystemAdmin).mockReset().mockRejectedValue(error())

          let answered: number | string
          try {
            const response = (await route[method]?.(requestFor(method), context())) as Response
            answered = response.status
          } catch (thrown) {
            answered = `threw ${thrown instanceof Error ? thrown.message : String(thrown)}`
          }
          const called =
            vi.mocked(requireAuth).mock.calls.length +
              vi.mocked(requireSystemAdmin).mock.calls.length >
            0
          if (!called) {
            failures.push(`${key}: no auth helper was called (does it belong in NO_AUTH_HELPER?)`)
            break
          }

          const known = KNOWN_FAILURES[key]?.includes(name) ?? false
          if (known && answered === status) {
            failures.push(
              `${key}: ${name} is answered with ${status} now: remove it from KNOWN_FAILURES`,
            )
          } else if (!known && answered !== status) {
            failures.push(`${key}: ${name} answered ${answered}, expected ${status}`)
          }
        }
      }

      expect(failures).toEqual([])
    })
  })

  it.each(Object.keys(NO_AUTH_HELPER))('%s does not use the auth helpers', (file) => {
    expect(files).toContain(file)
    const source = readFileSync(path.resolve(__dirname, file), 'utf8')
    expect(source).not.toMatch(/\brequire(Auth|SystemAdmin)\b/)
  })

  it('has no stale entries in KNOWN_FAILURES', () => {
    expect(Object.keys(KNOWN_FAILURES).filter((key) => !checked.has(key))).toEqual([])
  })
})
