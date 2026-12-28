/**
 * Deleting a user on Admin > Users. The admin undo history is shared by the
 * Users page, every project's Members and Roles tabs and every user's page:
 * a deletion takes the deleted user's entries out of it and nobody else's.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { type UserSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'
import { useDeleteUser } from '../use-delete-user'

const { signOut } = vi.hoisted(() => ({ signOut: vi.fn(async () => undefined) }))

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
}))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('next-auth/react', () => ({ signOut }))

const mockApiFetch = vi.mocked(apiFetch)

const ada: UserSnapshot = {
  id: 'u1',
  username: 'ada',
  name: 'Ada',
  email: 'ada@example.com',
  isSystemAdmin: false,
  isActive: true,
}
const bob: UserSnapshot = { ...ada, id: 'u2', username: 'bob', name: 'Bob' }

const member = (userId: string) => ({
  membershipId: `m-${userId}`,
  projectId: 'p1',
  userId,
  userName: userId,
  roleId: 'r1',
  roleName: 'Member',
})

let invalidated: string[]
const onDeleted = vi.fn()

function renderDelete(currentUsername = 'root') {
  const queryClient = new QueryClient()
  invalidated = []
  vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(async (filters) => {
    invalidated.push((filters?.queryKey ?? []).join('/'))
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(() => useDeleteUser({ currentUsername, onDeleted }), { wrapper })
}

const request = { permanent: true, confirmPassword: 'pw' }
const types = () => ({
  undo: useAdminUndoStore.getState().undoStack.map((action) => action.type),
  redo: useAdminUndoStore.getState().redoStack.map((action) => action.type),
})

beforeEach(() => {
  vi.clearAllMocks()
  useAdminUndoStore.getState().clear()
  mockApiFetch.mockImplementation(
    async () => new Response(JSON.stringify({ action: 'deleted' }), { status: 200 }),
  )
  // History of two users: ada's entries are on both stacks, bob's too
  const store = useAdminUndoStore.getState()
  store.pushUserDisable([bob])
  store.pushMemberRemove('p1', [member('u2')])
  store.pushUserMakeAdmin([ada])
  store.pushMemberAdd('p1', [member('u1')])
  store.pushUserEnable([bob])
  useAdminUndoStore.getState().undo()
  useAdminUndoStore.getState().undo()
})

describe('useDeleteUser', () => {
  it("removes the deleted user's entries from the undo history and keeps the others", async () => {
    expect(types()).toEqual({
      undo: ['userDisable', 'memberRemove', 'userMakeAdmin'],
      redo: ['userEnable', 'memberAdd'],
    })
    const { result } = renderDelete()

    await act(() => result.current.mutateAsync({ user: ada, ...request }))

    expect(mockApiFetch).toHaveBeenCalledWith(
      '/api/admin/users/ada?permanent=true',
      expect.objectContaining({ method: 'DELETE' }),
    )
    expect(types()).toEqual({ undo: ['userDisable', 'memberRemove'], redo: ['userEnable'] })
    expect(showToast.success).toHaveBeenCalledWith('User permanently deleted')
    expect(invalidated).toEqual(['admin/users'])
    expect(onDeleted).toHaveBeenCalledTimes(1)
  })

  it('disables instead of deleting when not permanent, and says so', async () => {
    mockApiFetch.mockImplementation(
      async () => new Response(JSON.stringify({ action: 'disabled' }), { status: 200 }),
    )
    const { result } = renderDelete()

    await act(() => result.current.mutateAsync({ user: bob, ...request, permanent: false }))

    expect(mockApiFetch).toHaveBeenCalledWith('/api/admin/users/bob', expect.anything())
    expect(showToast.success).toHaveBeenCalledWith('User disabled')
    expect(types()).toEqual({ undo: ['userMakeAdmin'], redo: ['memberAdd'] })
  })

  it('leaves the history alone when the server refuses', async () => {
    mockApiFetch.mockImplementation(
      async () => new Response(JSON.stringify({ error: 'Incorrect password' }), { status: 401 }),
    )
    const { result } = renderDelete()

    await act(async () => {
      await expect(result.current.mutateAsync({ user: ada, ...request })).rejects.toThrow(
        'Incorrect password',
      )
    })

    expect(types().undo).toHaveLength(3)
    expect(types().redo).toHaveLength(2)
    expect(showToast.error).toHaveBeenCalledWith('Incorrect password')
    expect(onDeleted).not.toHaveBeenCalled()
  })

  it('signs out an admin who deleted their own account', async () => {
    const { result } = renderDelete('ada')

    await act(() => result.current.mutateAsync({ user: ada, ...request }))

    expect(signOut).toHaveBeenCalledWith({ redirect: false })
    expect(showToast.success).not.toHaveBeenCalled()
    expect(onDeleted).not.toHaveBeenCalled()
  })
})
