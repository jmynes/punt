import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { GET } from '../route'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'u1' }),
  requireProjectByKey: vi.fn(async (k: string) => k),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/db', () => ({
  db: {
    ticket: { findFirst: vi.fn() },
    ticketActivity: { findMany: vi.fn() },
    comment: { findMany: vi.fn() },
    user: { findMany: vi.fn() },
    agent: { findMany: vi.fn() },
  },
}))
vi.mock('@/lib/prisma-selects', () => ({ USER_SELECT_SUMMARY: {} }))

const user = { id: 'u1', name: 'Jordan', username: 'jordan' }
const params = Promise.resolve({ projectId: 'PUNT', ticketId: 't1' })
const at = (s: number) => new Date(Date.UTC(2026, 11, 27, 5, 0, s))

type Entry = { id: string; type: string; agent: unknown }

async function getEntries(): Promise<Entry[]> {
  const res = await GET(new Request('http://localhost/x'), { params })
  expect(res.status).toBe(200)
  return (await res.json()).entries
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(db.ticket.findFirst).mockResolvedValue({ id: 't1' } as never)
  vi.mocked(db.user.findMany).mockResolvedValue([] as never)
  vi.mocked(db.agent.findMany).mockResolvedValue([{ id: 'a1', name: 'Claude' }] as never)
  vi.mocked(db.comment.findMany).mockResolvedValue([] as never)
  vi.mocked(db.ticketActivity.findMany).mockResolvedValue([] as never)
})

describe('GET activity: agent attribution', () => {
  it('marks single activities done by an agent and leaves manual ones unmarked', async () => {
    vi.mocked(db.ticketActivity.findMany).mockResolvedValue([
      {
        id: 'manual',
        action: 'updated',
        field: 'storyPoints',
        oldValue: null,
        newValue: '1',
        groupId: null,
        createdAt: at(2),
        user,
        agentId: null,
        agentName: null,
      },
      {
        id: 'by-agent',
        action: 'updated',
        field: 'description',
        oldValue: 'a',
        newValue: 'b',
        groupId: null,
        createdAt: at(1),
        user,
        agentId: 'a1',
        agentName: 'Old name',
      },
    ] as never)

    const entries = await getEntries()

    expect(entries.find((e) => e.id === 'by-agent')?.agent).toEqual({ id: 'a1', name: 'Claude' })
    expect(entries.find((e) => e.id === 'manual')?.agent).toBeNull()
  })

  it('carries the agent onto a grouped entry', async () => {
    const base = { groupId: 'g1', createdAt: at(1), user, agentId: 'a1', agentName: 'Claude' }
    vi.mocked(db.ticketActivity.findMany).mockResolvedValue([
      { ...base, id: 'x1', action: 'moved', field: 'status', oldValue: null, newValue: null },
      {
        ...base,
        id: 'x2',
        action: 'resolution_changed',
        field: 'resolution',
        oldValue: null,
        newValue: 'Done',
      },
    ] as never)

    const entries = await getEntries()

    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      type: 'activity_group',
      agent: { id: 'a1', name: 'Claude' },
    })
  })

  it('marks comments written by an agent, using the snapshot after the agent is gone', async () => {
    vi.mocked(db.agent.findMany).mockResolvedValue([] as never)
    vi.mocked(db.comment.findMany).mockResolvedValue([
      {
        id: 'c1',
        content: '**MCP Context:** x',
        createdAt: at(1),
        updatedAt: at(1),
        isSystemGenerated: true,
        source: 'mcp',
        author: user,
        agentId: 'gone',
        agentName: 'Claude',
      },
      {
        id: 'c2',
        content: 'typed by hand',
        createdAt: at(2),
        updatedAt: at(2),
        isSystemGenerated: false,
        source: null,
        author: user,
        agentId: null,
        agentName: null,
      },
    ] as never)

    const entries = await getEntries()

    expect(entries.find((e) => e.id === 'c1')?.agent).toEqual({ id: 'gone', name: 'Claude' })
    expect(entries.find((e) => e.id === 'c2')?.agent).toBeNull()
  })

  it('selects the agent columns from both tables', async () => {
    await getEntries()
    expect(vi.mocked(db.ticketActivity.findMany).mock.calls[0]?.[0]?.select).toMatchObject({
      agentId: true,
      agentName: true,
    })
    expect(vi.mocked(db.comment.findMany).mock.calls[0]?.[0]?.select).toMatchObject({
      agentId: true,
      agentName: true,
    })
  })
})
