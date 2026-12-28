/**
 * A role change made from a Members tab row must register the same undo entry
 * as the Roles tab does (`bulkMemberRoleChange`).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useAdminUndoStore } from '@/stores/admin-undo-store'
import { useMemberRoleChange } from '../use-member-role-change'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn() },
}))

const mockApiFetch = vi.mocked(apiFetch)
const PROJECT_ID = 'project-1'

const roles = [
  { id: 'role-owner', name: 'Owner' },
  { id: 'role-admin', name: 'Admin' },
  { id: 'role-member', name: 'Member' },
]

const members = [
  {
    id: 'm1',
    userId: 'u1',
    roleId: 'role-owner',
    user: { name: 'Olive' },
    role: { name: 'Owner' },
  },
  {
    id: 'm2',
    userId: 'u2',
    roleId: 'role-member',
    user: { name: 'Bob' },
    role: { name: 'Member' },
  },
]

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

function renderRoleChange() {
  return renderHook(() => useMemberRoleChange({ projectId: PROJECT_ID, members, roles }), {
    wrapper,
  })
}

describe('useMemberRoleChange', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAdminUndoStore.getState().clear()
    mockApiFetch.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }))
  })

  it('updates the role through the members API', async () => {
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-admin'))

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockApiFetch.mock.calls[0]
    expect(url).toBe(`/api/projects/${PROJECT_ID}/members/m2`)
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(init?.body as string)).toEqual({ roleId: 'role-admin' })
  })

  it('registers an undo entry with the previous and new role', async () => {
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-admin'))

    expect(useAdminUndoStore.getState().undoStack).toHaveLength(1)
    expect(useAdminUndoStore.getState().undoStack[0]).toMatchObject({
      type: 'bulkMemberRoleChange',
      projectId: PROJECT_ID,
      members: [
        {
          membershipId: 'm2',
          userId: 'u2',
          userName: 'Bob',
          previousRoleId: 'role-member',
          previousRoleName: 'Member',
          newRoleId: 'role-admin',
          newRoleName: 'Admin',
        },
      ],
    })
  })

  it('announces the change like the Roles tab does, with the undo shortcut', async () => {
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-admin'))

    expect(showToast.success).toHaveBeenCalledTimes(1)
    expect(showToast.success).toHaveBeenCalledWith('Changed Bob to Admin (Ctrl+Z to undo)')
  })

  it('shows no success toast when the update fails', async () => {
    mockApiFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Cannot assign this role' }), { status: 403 }),
    )
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-admin'))

    expect(showToast.success).not.toHaveBeenCalled()
  })

  it('registers nothing when the update fails', async () => {
    mockApiFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: 'Cannot assign this role' }), { status: 403 }),
    )
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-admin'))

    expect(useAdminUndoStore.getState().undoStack).toHaveLength(0)
    expect(showToast.error).toHaveBeenCalledWith('Cannot assign this role')
  })

  it('does nothing when the role is unchanged or the member is unknown', async () => {
    const { result } = renderRoleChange()

    await act(() => result.current('m2', 'role-member'))
    await act(() => result.current('nope', 'role-admin'))

    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(useAdminUndoStore.getState().undoStack).toHaveLength(0)
  })
})
