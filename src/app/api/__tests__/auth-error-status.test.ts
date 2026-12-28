/**
 * Routes with their own catch blocks must still answer 401 / 403 when the auth
 * helpers reject the caller. They used to compare the error message with a
 * string the helpers never throw ("Not authenticated", "Forbidden"), or had no
 * catch at all, and answered 500.
 *
 * The helpers are real here; only the session and the database are mocked.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  user: null as null | { id: string; isSystemAdmin: boolean; isActive: boolean },
}))

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (state.user ? { user: { id: state.user.id } } : null)),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/db', () => ({
  db: {
    user: {
      findUnique: vi.fn(async () =>
        state.user
          ? { username: 'someone', email: null, name: 'Someone', avatar: null, ...state.user }
          : null,
      ),
    },
  },
}))

// The chat machinery is not under test here. Mocking it keeps those modules
// (provider SDK wrappers, tool executor, session encryption) out of this file.
vi.mock('@/lib/chat/context', () => ({ buildSystemPrompt: vi.fn() }))
vi.mock('@/lib/chat/providers', () => ({ getUserProvider: vi.fn() }))
vi.mock('@/lib/chat/encryption', () => ({
  decryptSession: vi.fn(),
  encryptSession: vi.fn(),
  extractMcpServerDetails: vi.fn(),
  validateSessionCredentials: vi.fn(),
}))

import { GET as DATABASE_STATS } from '../admin/database/stats/route'
import { POST as WIPE } from '../admin/database/wipe/route'
import { POST as WIPE_PROJECTS } from '../admin/database/wipe-projects/route'
import { POST as VERIFY_CREDENTIALS } from '../auth/verify-credentials/route'
import { POST as CHAT } from '../chat/route'
import {
  DELETE as SESSION_DELETE,
  GET as SESSION_GET,
  PATCH as SESSION_PATCH,
  POST as SESSION_POST,
} from '../me/claude-session/route'

function post(body: unknown = {}) {
  return new Request('http://localhost/api/x', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type Run = () => Promise<Response>

const ANY_USER_ROUTES: Array<[string, Run]> = [
  ['POST /api/chat', () => CHAT(post({ messages: [] }))],
  ['GET /api/me/claude-session', () => SESSION_GET()],
  ['POST /api/me/claude-session', () => SESSION_POST(post())],
  ['PATCH /api/me/claude-session', () => SESSION_PATCH(post())],
  ['DELETE /api/me/claude-session', () => SESSION_DELETE(post())],
]

const ADMIN_ROUTES: Array<[string, Run]> = [
  ['POST /api/auth/verify-credentials', () => VERIFY_CREDENTIALS(post({ password: 'x' }))],
  ['GET /api/admin/database/stats', () => DATABASE_STATS()],
  ['POST /api/admin/database/wipe-projects', () => WIPE_PROJECTS(post())],
  ['POST /api/admin/database/wipe', () => WIPE(post())],
]

beforeEach(() => {
  state.user = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('routes with their own catch blocks', () => {
  it.each([...ANY_USER_ROUTES, ...ADMIN_ROUTES])(
    '%s answers 401 without a session',
    async (_name, run) => {
      const response = await run()
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    },
  )

  it.each(ADMIN_ROUTES)(
    '%s answers 403 for a user who is not a system admin',
    async (_name, run) => {
      state.user = { id: 'u1', isSystemAdmin: false, isActive: true }
      const response = await run()
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Forbidden: System admin required' })
    },
  )
})
