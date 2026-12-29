import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { GET, POST } from '../route'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(),
  requireProjectByKey: vi.fn(async (k: string) => k),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/db', () => {
  const db = {
    ticket: { findFirst: vi.fn() },
    comment: { create: vi.fn(), findMany: vi.fn() },
    agent: { findMany: vi.fn() },
    // The comment is saved in a transaction, with the files it embeds
    upload: { updateMany: vi.fn(async () => ({ count: 0 })) },
    $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run(db)),
  }
  return { db }
})
vi.mock('@/lib/events', () => ({ projectEvents: { emitTicketEvent: vi.fn() } }))
vi.mock('@/lib/prisma-selects', () => ({ USER_SELECT_SUMMARY: {} }))

const mAuth = vi.mocked(requireAuth)
const mCreate = vi.mocked(db.comment.create)
const mFindMany = vi.mocked(db.comment.findMany)
const mAgents = vi.mocked(db.agent.findMany)
const params = Promise.resolve({ projectId: 'PUNT', ticketId: 't1' })

function post(body: unknown) {
  return POST(
    new Request('http://localhost/api/projects/PUNT/tickets/t1/comments', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params },
  )
}

const row = {
  id: 'c1',
  content: 'hi',
  isSystemGenerated: false,
  source: null,
  author: { id: 'u1', name: 'Jordan' },
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(db.ticket.findFirst).mockResolvedValue({ id: 't1' } as never)
  mAgents.mockResolvedValue([] as never)
})

describe('POST comments', () => {
  it('records the agent when the request used an agent API key', async () => {
    mAuth.mockResolvedValue({ id: 'u1', agentId: 'a1', agentName: 'Claude' } as never)
    mCreate.mockResolvedValue({ ...row, agentId: 'a1', agentName: 'Claude' } as never)

    const res = await post({ content: 'hi', isSystemGenerated: true, source: 'mcp' })

    expect(res.status).toBe(201)
    expect(mCreate.mock.calls[0]?.[0].data).toMatchObject({
      authorId: 'u1',
      agentId: 'a1',
      agentName: 'Claude',
    })
    expect((await res.json()).agent).toEqual({ id: 'a1', name: 'Claude' })
  })

  it('records no agent for a browser session', async () => {
    mAuth.mockResolvedValue({ id: 'u1' } as never)
    mCreate.mockResolvedValue({ ...row, agentId: null, agentName: null } as never)

    const res = await post({ content: 'hi' })

    expect(mCreate.mock.calls[0]?.[0].data).toMatchObject({ agentId: null, agentName: null })
    expect((await res.json()).agent).toBeNull()
  })

  it('ignores an agent supplied in the request body', async () => {
    mAuth.mockResolvedValue({ id: 'u1' } as never)
    mCreate.mockResolvedValue({ ...row, agentId: null, agentName: null } as never)

    await post({ content: 'hi', agentId: 'forged', agentName: 'Forged' })

    expect(mCreate.mock.calls[0]?.[0].data).toMatchObject({ agentId: null, agentName: null })
  })
})

describe('GET comments', () => {
  it('returns the agent for each comment, preferring the live name', async () => {
    mAuth.mockResolvedValue({ id: 'u1' } as never)
    mFindMany.mockResolvedValue([
      { ...row, id: 'c1', agentId: 'a1', agentName: 'Old name' },
      { ...row, id: 'c2', agentId: 'gone', agentName: 'Revoked agent' },
      { ...row, id: 'c3', agentId: null, agentName: null },
    ] as never)
    mAgents.mockResolvedValue([{ id: 'a1', name: 'Claude' }] as never)

    const res = await GET(new Request('http://localhost/x'), { params })
    const body = await res.json()

    expect(body.map((c: { agent: unknown }) => c.agent)).toEqual([
      { id: 'a1', name: 'Claude' },
      { id: 'gone', name: 'Revoked agent' },
      null,
    ])
    expect(body[0]).not.toHaveProperty('agentName')
  })
})
