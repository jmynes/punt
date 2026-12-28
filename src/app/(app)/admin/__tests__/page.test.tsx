/**
 * The admin overview queries user and agent totals itself, so it must check
 * for a system admin itself: the layout's redirect does not stop a page that
 * is already rendering.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

class RedirectSignal extends Error {
  constructor(public readonly url: string) {
    super(`redirect:${url}`)
  }
}

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new RedirectSignal(url)
  }),
}))

vi.mock('@/lib/auth-helpers', () => ({
  requireSystemAdmin: vi.fn(),
}))

vi.mock('@/lib/db', () => ({
  db: {
    user: { count: vi.fn().mockResolvedValue(7) },
    agent: { count: vi.fn().mockResolvedValue(3) },
  },
}))

import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import AdminDashboard from '../page'

const mockRequireSystemAdmin = vi.mocked(requireSystemAdmin)

describe('admin overview page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('redirects a non-admin without reading any totals', async () => {
    mockRequireSystemAdmin.mockRejectedValue(new Error('Forbidden: System admin required'))

    await expect(AdminDashboard()).rejects.toMatchObject({ url: '/' })

    expect(db.user.count).not.toHaveBeenCalled()
    expect(db.agent.count).not.toHaveBeenCalled()
  })

  it('redirects a signed-out visitor without reading any totals', async () => {
    mockRequireSystemAdmin.mockRejectedValue(new Error('Unauthorized'))

    await expect(AdminDashboard()).rejects.toMatchObject({ url: '/' })

    expect(db.user.count).not.toHaveBeenCalled()
  })

  it('renders the totals for a system admin', async () => {
    mockRequireSystemAdmin.mockResolvedValue({
      id: 'admin-1',
      username: 'admin',
      email: null,
      name: 'Admin',
      avatar: null,
      isSystemAdmin: true,
      isActive: true,
    })

    const page = await AdminDashboard()

    expect(page).toBeTruthy()
    expect(db.user.count).toHaveBeenCalledTimes(3)
    expect(db.agent.count).toHaveBeenCalledTimes(1)
  })
})
