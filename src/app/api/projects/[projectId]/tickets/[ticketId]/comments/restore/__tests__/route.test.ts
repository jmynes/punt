import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { POST } from '../route'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'u1' }),
  requireProjectByKey: vi.fn(async (k: string) => k),
  requireMembership: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/db', () => ({
  db: {
    ticket: { findFirst: vi.fn() },
    user: { findMany: vi.fn() },
    comment: { create: vi.fn((args: unknown) => args) },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  },
}))
vi.mock('@/lib/events', () => ({ projectEvents: { emitTicketEvent: vi.fn() } }))
vi.mock('@/lib/prisma-selects', () => ({ USER_SELECT_SUMMARY: {} }))

const params = Promise.resolve({ projectId: 'PUNT', ticketId: 't1' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(db.ticket.findFirst).mockResolvedValue({ id: 't1' } as never)
  vi.mocked(db.user.findMany).mockResolvedValue([{ id: 'u1' }] as never)
})

describe('POST comments/restore', () => {
  it('keeps the original agent attribution when undoing a ticket deletion', async () => {
    await POST(
      new Request('http://localhost/x', {
        method: 'POST',
        body: JSON.stringify({
          comments: [
            {
              content: '**MCP Context:** x',
              authorId: 'u1',
              isSystemGenerated: true,
              source: 'mcp',
              agentId: 'a1',
              agentName: 'Claude',
            },
            { content: 'by hand', authorId: 'u1' },
          ],
        }),
      }),
      { params },
    )

    const calls = vi.mocked(db.comment.create).mock.calls.map((c) => c[0].data)
    expect(calls[0]).toMatchObject({ agentId: 'a1', agentName: 'Claude' })
    expect(calls[1]).toMatchObject({ agentId: null, agentName: null })
  })
})
