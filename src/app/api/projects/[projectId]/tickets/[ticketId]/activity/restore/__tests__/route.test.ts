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
    ticketActivity: { create: vi.fn((args: unknown) => args) },
    $transaction: vi.fn(async (ops: unknown[]) => ops),
  },
}))

const params = Promise.resolve({ projectId: 'PUNT', ticketId: 't1' })

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(db.ticket.findFirst).mockResolvedValue({ id: 't1' } as never)
  vi.mocked(db.user.findMany).mockResolvedValue([{ id: 'u1' }] as never)
})

describe('POST activity/restore', () => {
  it('keeps the original agent attribution when undoing a ticket deletion', async () => {
    const res = await POST(
      new Request('http://localhost/x', {
        method: 'POST',
        body: JSON.stringify({
          activities: [
            {
              action: 'updated',
              field: 'description',
              userId: 'u1',
              agentId: 'a1',
              agentName: 'Claude',
              createdAt: '2026-12-27T05:44:00.000Z',
            },
            {
              action: 'updated',
              field: 'storyPoints',
              userId: 'u1',
              createdAt: '2026-12-27T07:13:00.000Z',
            },
          ],
        }),
      }),
      { params },
    )

    expect(res.status).toBe(200)
    const calls = vi.mocked(db.ticketActivity.create).mock.calls.map((c) => c[0].data)
    expect(calls[0]).toMatchObject({ agentId: 'a1', agentName: 'Claude' })
    expect(calls[1]).toMatchObject({ agentId: null, agentName: null })
  })
})
