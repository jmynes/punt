import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => {
  // The deletion runs in a transaction (src/lib/account-deletion.ts); the mock
  // transaction client is the mock database itself
  const db: Record<string, unknown> = {
    user: { findUnique: vi.fn(), delete: vi.fn() },
    // The projects the user owns: none, unless a test says otherwise
    projectMember: { findMany: vi.fn(async () => []) },
    project: { findMany: vi.fn(async () => []) },
    rateLimit: { deleteMany: vi.fn() },
    // The record of the deleted account, and the marks on what the user wrote
    deletedUser: { create: vi.fn() },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  }
  db.$transaction = vi.fn(async (run: (tx: unknown) => unknown) => run(db))
  return { db }
})
vi.mock('@/lib/auth-helpers', () => ({ requireAuth: vi.fn() }))
vi.mock('@/lib/rate-limit', async () =>
  (await import('@/__tests__/utils/rate-limit-mock')).mockRateLimitModule(),
)
vi.mock('@/lib/password', () => ({ verifyPassword: vi.fn() }))
vi.mock('@/lib/demo/demo-config', () => ({ isDemoMode: vi.fn(() => false) }))

import { requireAuth } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents, type UserEvent } from '@/lib/events'
import { verifyPassword } from '@/lib/password'
import { DELETE } from '../account/route'

// biome-ignore lint/suspicious/noExplicitAny: partial mock for testing
const mockDb = vi.mocked(db) as any
const USER_ID = 'account-test-user'

function deleteRequest(body: unknown, tabId?: string): Request {
  return new Request('http://localhost:3000/api/me/account', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...(tabId && { 'X-Tab-Id': tabId }) },
    body: JSON.stringify(body),
  })
}

const validBody = { password: 'CurrentPassword1', confirmation: 'DELETE MY ACCOUNT' }

describe('DELETE /api/me/account', () => {
  let received: UserEvent[]

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({ id: USER_ID } as never)
    vi.mocked(verifyPassword).mockResolvedValue(true)
    mockDb.user.findUnique.mockResolvedValue({
      passwordHash: 'hash',
      totpEnabled: false,
      totpSecret: null,
      totpRecoveryCodes: null,
      isSystemAdmin: false,
      username: 'leaving',
      name: 'Leaving User',
      email: null,
      avatarColor: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    })
    mockDb.user.delete.mockResolvedValue({ id: USER_ID })
    mockDb.projectMember.findMany.mockResolvedValue([])
    mockDb.project.findMany.mockResolvedValue([])
    mockDb.rateLimit.deleteMany.mockResolvedValue({ count: 0 })
    received = []
  })

  it("deletes the account and tells the user's other tabs to sign out", async () => {
    // The tab that asked signs itself out; the user's other tabs and browsers
    // only learn it from this notice, which also ends their event streams.
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))
    const closeStream = vi.fn()
    const unregister = projectEvents.registerStream({ userId: USER_ID, close: closeStream })

    const response = await DELETE(deleteRequest(validBody, 'tab-that-asked'))
    unsubscribe()
    unregister()

    expect(response.status).toBe(200)
    expect(mockDb.user.delete).toHaveBeenCalledWith({ where: { id: USER_ID } })
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      type: 'user.updated',
      userId: USER_ID,
      tabId: 'tab-that-asked',
      changes: { sessionInvalidated: true },
    })
    expect(closeStream).toHaveBeenCalledTimes(1)
  })

  it('sends no notice when the password is wrong', async () => {
    vi.mocked(verifyPassword).mockResolvedValue(false)
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()

    expect(response.status).toBe(401)
    expect(mockDb.user.delete).not.toHaveBeenCalled()
    expect(received).toEqual([])
  })

  it('sends no notice when the only system administrator tries to leave', async () => {
    mockDb.user.findUnique.mockResolvedValue({
      passwordHash: 'hash',
      totpEnabled: false,
      totpSecret: null,
      totpRecoveryCodes: null,
      isSystemAdmin: true,
      isActive: true,
    })
    // The active system administrators, locked and counted inside the transaction
    mockDb.$queryRaw.mockResolvedValue([{ id: USER_ID }])
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Cannot delete the only system administrator account',
    })
    expect(mockDb.user.delete).not.toHaveBeenCalled()
    expect(received).toEqual([])
  })

  it('names the projects, and sends no notice, when their only owner tries to leave', async () => {
    mockDb.projectMember.findMany.mockResolvedValue([{ projectId: 'p1' }, { projectId: 'p2' }])
    mockDb.project.findMany.mockResolvedValue([{ key: 'ALPHA' }, { key: 'BETA' }])
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error:
        'You are the only owner of projects ALPHA, BETA. Make another member an owner or delete the projects first, then delete your account.',
      projectKeys: ['ALPHA', 'BETA'],
    })
    expect(mockDb.user.delete).not.toHaveBeenCalled()
    expect(received).toEqual([])
  })

  it('answers 404, not 500, when another request deleted the account first', async () => {
    // What Prisma reports for a delete that finds no row: the same request
    // sent twice (two tabs), the second arriving while the first commits
    mockDb.user.delete.mockRejectedValue(
      Object.assign(new Error('No record was found for a delete'), { code: 'P2025' }),
    )
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found: this item no longer exists' })
    expect(received).toEqual([])
  })

  it('refuses with a reason, not a 500, when a record still refers to the user', async () => {
    // What the database answers when a foreign key neither cascades nor sets
    // null: an install that has not applied the schema yet (pnpm db:push)
    mockDb.user.delete.mockRejectedValue(
      Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' }),
    )
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()
    consoleError.mockRestore()

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error:
        'This account cannot be deleted because other records still refer to it. Nothing was deleted.',
    })
    expect(received).toEqual([])
  })

  it('answers 500 for a failure it does not know, and sends no notice', async () => {
    mockDb.user.delete.mockRejectedValue(new Error('connection lost'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))

    const response = await DELETE(deleteRequest(validBody))
    unsubscribe()
    consoleError.mockRestore()

    expect(response.status).toBe(500)
    expect(received).toEqual([])
  })
})
