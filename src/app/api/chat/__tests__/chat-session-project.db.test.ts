/**
 * POST /api/chat creates the chat session on first use and records the project
 * the conversation started in (real test database; the session and the model
 * provider are mocked).
 *
 * The project id comes from the request body. Only a project the user can see
 * (`visibleProjectsWhere`) may be recorded: anything else is dropped, as the
 * system prompt already does with it.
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

// What the route handed the provider on the last call
const provider = vi.hoisted(() => ({ params: null as Record<string, unknown> | null }))

// A provider that answers one line and stops: no model is called
vi.mock('@/lib/chat/providers', () => ({
  getUserProvider: vi.fn(async () => ({
    id: 'anthropic',
    name: 'Test provider',
    isConfigured: async () => true,
    sendMessage: async (params: { onEvent: (event: unknown) => void }) => {
      provider.params = params
      params.onEvent({ type: 'text', content: 'Hello' })
      params.onEvent({ type: 'done' })
    },
  })),
}))

import { POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const MEMBER: Actor = {
  id: 'chatproj-member',
  username: 'chatproj-member',
  name: 'Member',
  isSystemAdmin: false,
}
const ADMIN: Actor = {
  id: 'chatproj-admin',
  username: 'chatproj-admin',
  name: 'Admin',
  isSystemAdmin: true,
}
const USERS = [MEMBER, ADMIN]

const MINE = { id: 'chatproj-mine', key: 'CHATPMINE' }
const THEIRS = { id: 'chatproj-theirs', key: 'CHATPTHEIRS' }

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [MINE.id, THEIRS.id] } } })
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
  for (const p of [MINE, THEIRS]) {
    await db.project.create({ data: { id: p.id, name: p.key, key: p.key } })
  }
  const role = await db.role.create({ data: { name: 'Member', projectId: MINE.id, position: 2 } })
  await db.projectMember.create({
    data: { userId: MEMBER.id, projectId: MINE.id, roleId: role.id },
  })
}

/** Send one chat message and return the session it created. */
async function chat(user: Actor, projectId: string | undefined) {
  session.user = user
  const response = await POST(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'Hello there' }],
        context: projectId === undefined ? {} : { projectId },
      }),
    }),
  )
  // Read the stream to its end, so the route has finished writing
  const text = await response.text()
  const sessions = await db.chatSession.findMany({ where: { userId: user.id } })
  return { status: response.status, text, sessions }
}

beforeEach(async () => {
  await seed()
})

afterEach(() => {
  session.user = null
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/chat: the project recorded on a new session', () => {
  it('records a project the user is a member of', async () => {
    const { status, sessions } = await chat(MEMBER, MINE.id)

    expect(status).toBe(200)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].projectId).toBe(MINE.id)
  })

  it('does not record a project the user cannot see', async () => {
    const { status, text, sessions } = await chat(MEMBER, THEIRS.id)

    // The conversation goes on, without a project
    expect(status).toBe(200)
    expect(text).toContain('Hello')
    expect(sessions).toHaveLength(1)
    expect(sessions[0].projectId).toBeNull()
  })

  it('does not fail on a project that does not exist', async () => {
    const { status, sessions } = await chat(MEMBER, 'no-such-project')

    expect(status).toBe(200)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].projectId).toBeNull()
  })

  it('records any project for a system admin, who can see them all', async () => {
    const { sessions } = await chat(ADMIN, THEIRS.id)

    expect(sessions[0].projectId).toBe(THEIRS.id)
  })

  it('tells the provider who is chatting, and through which agent', async () => {
    // A request made with an agent's API key: requireAuth() names the agent
    const viaAgent = { ...MEMBER, agentId: 'agent-1', agentName: 'Claude' }

    await chat(viaAgent, MINE.id)

    // The tools the provider runs act for this user and attribute their
    // writes to this agent (executeTool reads nothing else of it)
    expect(provider.params).toMatchObject({
      userId: MEMBER.id,
      agent: { agentId: 'agent-1', agentName: 'Claude' },
    })
  })

  it('records no project when none is given', async () => {
    const { status, sessions } = await chat(MEMBER, undefined)

    expect(status).toBe(200)
    expect(sessions[0].projectId).toBeNull()
  })
})
