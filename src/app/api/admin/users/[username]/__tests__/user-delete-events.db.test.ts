/**
 * Integration tests for the real-time notice that DELETE /api/admin/users/[username]
 * sends to the deleted or disabled user's open tabs (real test database, auth mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { projectEvents, type UserEvent } from '@/lib/events'

const ACTOR_ID = 'user-delete-events-actor'
const TARGET_ID = 'user-delete-events-target'
const TARGET_USERNAME = 'user-delete-events-target'
const TAB_ID = 'admin-tab-1'

vi.mock('@/lib/auth-helpers', () => ({
  requireSystemAdmin: vi.fn().mockResolvedValue({ id: 'user-delete-events-actor' }),
}))
// The admin re-enters their password; these tests are not about that check
vi.mock('@/lib/password', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/password')>()),
  verifyPassword: vi.fn().mockResolvedValue(true),
}))

import { DELETE } from '../route'

async function deleteUser(query = '', username = TARGET_USERNAME) {
  const response = await DELETE(
    new Request(`http://localhost/api/admin/users/${username}${query}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
      body: JSON.stringify({ confirmPassword: 'whatever' }),
    }),
    { params: Promise.resolve({ username }) },
  )
  return { status: response.status, body: await response.json() }
}

async function cleanup() {
  await db.user.deleteMany({ where: { id: { in: [ACTOR_ID, TARGET_ID] } } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { in: [ACTOR_ID, TARGET_ID] } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

describe('DELETE /api/admin/users/[username]: real-time notice', () => {
  let received: UserEvent[]
  let unsubscribe: () => void

  beforeEach(async () => {
    await cleanup()
    await db.user.createMany({
      data: [
        {
          id: ACTOR_ID,
          username: 'user-delete-events-actor',
          name: 'Actor',
          passwordHash: 'x',
          isSystemAdmin: true,
        },
        { id: TARGET_ID, username: TARGET_USERNAME, name: 'Target', passwordHash: 'x' },
      ],
    })
    received = []
    unsubscribe = projectEvents.subscribeToUsers((event) => received.push(event))
  })

  afterEach(async () => {
    unsubscribe()
    await cleanup()
  })

  it('soft delete tells the disabled user to sign out', async () => {
    const { status, body } = await deleteUser()

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, action: 'disabled' })
    expect((await db.user.findUnique({ where: { id: TARGET_ID } }))?.isActive).toBe(false)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      type: 'user.updated',
      userId: TARGET_ID,
      tabId: TAB_ID,
      changes: { isActive: false, sessionInvalidated: true },
    })
  })

  it('permanent delete tells the deleted user to sign out', async () => {
    const { status, body } = await deleteUser('?permanent=true')

    expect(status).toBe(200)
    expect(body).toEqual({ success: true, action: 'deleted' })
    expect(await db.user.findUnique({ where: { id: TARGET_ID } })).toBeNull()
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      type: 'user.updated',
      userId: TARGET_ID,
      tabId: TAB_ID,
      changes: { sessionInvalidated: true },
    })
  })

  it("closes the user's open event streams in both cases", async () => {
    const close = vi.fn()
    const unregister = projectEvents.registerStream({ userId: TARGET_ID, close })

    await deleteUser()

    expect(close).toHaveBeenCalledTimes(1)
    unregister()
  })

  it('sends nothing when the user does not exist', async () => {
    const { status } = await deleteUser('', 'user-delete-events-nobody')

    expect(status).toBe(404)
    expect(received).toEqual([])
  })
})
