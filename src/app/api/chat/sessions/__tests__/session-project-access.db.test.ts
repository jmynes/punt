/**
 * POST /api/chat/sessions records the project a conversation belongs to (real
 * test database; only the session is mocked).
 *
 * The project id comes from the request body. It is accepted for a project
 * the user can see (`visibleProjectsWhere`): one they are a member of, and any
 * project for a system admin, who sees them all everywhere else in the app.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

type Actor = { id: string; username: string; name: string; isSystemAdmin: boolean }

const session = vi.hoisted(() => ({ user: null as Actor | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import { POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const actor = (name: string, isSystemAdmin = false): Actor => ({
  id: `chatsess-${name}`,
  username: `chatsess-${name}`,
  name,
  isSystemAdmin,
})
const MEMBER = actor('member')
const ADMIN = actor('admin', true)
const OUTSIDER = actor('outsider')
const USERS = [MEMBER, ADMIN, OUTSIDER]

const PROJECT = { id: 'chatsess-project', key: 'CHATSESS' }

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS.map((u) => u.id) } } })
}

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((u) => ({
      id: u.id,
      username: u.username,
      name: u.name,
      passwordHash: 'x',
      isSystemAdmin: u.isSystemAdmin,
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: PROJECT.key, key: PROJECT.key } })
  const role = await db.role.create({
    data: { name: 'Member', projectId: PROJECT.id, position: 2 },
  })
  await db.projectMember.create({
    data: { userId: MEMBER.id, projectId: PROJECT.id, roleId: role.id },
  })
}

async function createSession(user: Actor, projectId?: string) {
  session.user = user
  const response = await POST(
    new Request('http://localhost/api/chat/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Planning', ...(projectId && { projectId }) }),
    }),
  )
  return { status: response.status, body: await response.json() }
}

const sessionCount = (user: Actor) => db.chatSession.count({ where: { userId: user.id } })

beforeEach(async () => {
  await seed()
})

afterEach(() => {
  session.user = null
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/chat/sessions: the project of a new session', () => {
  it('accepts a project the user is a member of', async () => {
    const { status, body } = await createSession(MEMBER, PROJECT.id)

    expect(status).toBe(201)
    expect(body).toMatchObject({ name: 'Planning', projectId: PROJECT.id })
  })

  it('accepts any project for a system admin, who is a member of none', async () => {
    const { status, body } = await createSession(ADMIN, PROJECT.id)

    expect(status).toBe(201)
    expect(body.projectId).toBe(PROJECT.id)
  })

  it('refuses a project the user cannot see, and one that does not exist, the same way', async () => {
    const hidden = await createSession(OUTSIDER, PROJECT.id)
    const missing = await createSession(OUTSIDER, 'no-such-project')

    expect(hidden).toEqual({ status: 403, body: { error: 'Not a member of this project' } })
    expect(missing).toEqual(hidden)
    expect(await sessionCount(OUTSIDER)).toBe(0)
  })

  it('answers 403, not 500, for a project that does not exist, to a system admin too', async () => {
    const { status } = await createSession(ADMIN, 'no-such-project')

    expect(status).toBe(403)
    expect(await sessionCount(ADMIN)).toBe(0)
  })

  it('creates a session without a project', async () => {
    const { status, body } = await createSession(OUTSIDER)

    expect(status).toBe(201)
    expect(body.projectId).toBeNull()
  })
})
