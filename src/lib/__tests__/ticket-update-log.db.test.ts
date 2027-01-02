/**
 * An update that fails in the database leaves a trace in the server log, and
 * the trace must not contain what the user wrote: the log is read by people
 * who cannot see the project (real test database, real route handler).
 */

import { inspect } from 'node:util'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth-helpers')>()),
  requireAuth: vi.fn(async () => ({ ...session.user, email: null, avatar: null, isActive: true })),
}))

import { PATCH } from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('tulog', 'TULOG')

beforeAll(fixture.seed)
afterAll(fixture.cleanup)
afterEach(() => vi.restoreAllMocks())

it('names the fields of an update that failed, not their text', async () => {
  const ticketId = await fixture.ticket('one', 1, fixture.bob)
  session.user = fixture.bob
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})

  // PostgreSQL stores no NUL in a text: nothing before the database refuses it
  const response = await PATCH(
    jsonRequest({ title: 'Secret title', description: 'Secret description \u0000' }, 'PATCH'),
    { params: Promise.resolve({ projectId: fixture.key, ticketId }) },
  )

  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({ error: 'Internal server error' })
  const written = inspect(log.mock.calls, { depth: 20 })
  expect(written).not.toContain('Secret')
  expect(written).toContain("'title', 'description'")
  expect(written).toContain('PrismaClient')
  const { title } = await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })
  expect(title).toBe('one')
})
