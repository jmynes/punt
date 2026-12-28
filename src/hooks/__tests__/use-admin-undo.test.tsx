/**
 * The shared undo/redo hook for the pages that use the admin undo stacks, with
 * member entries (the Users page's user entries are covered in
 * use-admin-user-undo.test.tsx), and the keyboard shortcut hook.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdminUndoScope } from '@/lib/admin-undo'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { type MemberSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'
import { useAdminUndo, useAdminUndoShortcuts } from '../use-admin-undo'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-from-realtime' }))

const mockApiFetch = vi.mocked(apiFetch)

const member = (userId: string, projectId = 'p1'): MemberSnapshot => ({
  membershipId: `m-${userId}`,
  projectId,
  userId,
  userName: userId,
  roleId: 'role-member',
  roleName: 'Member',
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

let invalidated: string[]

function renderUndo(scope: AdminUndoScope | null, tabId?: string) {
  const queryClient = new QueryClient()
  invalidated = []
  vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(async (filters) => {
    invalidated.push((filters?.queryKey ?? []).join('/'))
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(() => useAdminUndo(scope, tabId), { wrapper })
}

const stacks = () => {
  const { undoStack, redoStack } = useAdminUndoStore.getState()
  return { undoStack, redoStack }
}
const userIds = (stack: ReturnType<typeof stacks>['undoStack']) =>
  stack.map((action) => ('members' in action ? action.members.map((m) => m.userId) : []))

const P1: AdminUndoScope = { kind: 'project', projectId: 'p1' }

beforeEach(() => {
  vi.clearAllMocks()
  useAdminUndoStore.getState().clear()
  mockApiFetch.mockImplementation(async () => json({ id: 'm-new' }))
})

describe('useAdminUndo', () => {
  it('splits a bulk entry on a partial failure: the applied part can be redone, the rest retried', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada'), member('bob')])
    mockApiFetch.mockImplementation(async (_, init) =>
      JSON.parse(String(init?.body)).userId === 'bob'
        ? json({ error: 'Internal server error' }, 500)
        : json({ id: 'm-ada-2' }),
    )
    const { result } = renderUndo(P1)

    await act(() => result.current.handleUndo())

    expect(userIds(stacks().undoStack)).toEqual([['bob']])
    expect(userIds(stacks().redoStack)).toEqual([['ada']])
    expect(showToast.error).toHaveBeenCalledWith(
      'Failed to undo for 1 of 2 members: Internal server error',
    )
    expect(showToast.success).not.toHaveBeenCalled()

    // Redo removes the membership the undo created, by its new id
    mockApiFetch.mockImplementation(async () => json({}))
    await act(() => result.current.handleRedo())
    expect(mockApiFetch.mock.calls.at(-1)?.[0]).toBe('/api/projects/p1/members/m-ada-2')
    expect(userIds(stacks().undoStack)).toEqual([['bob'], ['ada']])
    expect(stacks().redoStack).toEqual([])
  })

  it('splits a redo the same way', async () => {
    useAdminUndoStore.getState().pushMemberAdd('p1', [member('ada'), member('bob')])
    const { result } = renderUndo(P1)
    await act(() => result.current.handleUndo())
    mockApiFetch.mockImplementation(async (_, init) =>
      JSON.parse(String(init?.body)).userId === 'ada'
        ? json({ error: 'Service unavailable' }, 503)
        : json({ id: 'm-bob-2' }),
    )

    await act(() => result.current.handleRedo())

    expect(userIds(stacks().redoStack)).toEqual([['ada']])
    expect(userIds(stacks().undoStack)).toEqual([['bob']])
    expect(showToast.error).toHaveBeenCalledWith(
      'Failed to redo for 1 of 2 members: Service unavailable',
    )
  })

  describe('an entry that can never be applied', () => {
    /** Two removals on the stack; restoring bob (the newer one) is answered with `status` */
    function removedAdaThenBob(status: number, error: string) {
      useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
      useAdminUndoStore.getState().pushMemberRemove('p1', [member('bob')])
      mockApiFetch.mockImplementation(async (_, init) =>
        JSON.parse(String(init?.body)).userId === 'bob'
          ? json({ error }, status)
          : json({ id: 'm-ada-2' }),
      )
    }

    it.each([
      [400, 'Cannot add disabled user to project'],
      [403, 'Forbidden: Missing permission'],
      [404, 'User not found'],
      [409, 'Conflict'],
    ])(
      '%i: is removed, says so, and the next undo reaches the older entry',
      async (status, error) => {
        removedAdaThenBob(status, error)
        const { result } = renderUndo(P1)

        await act(() => result.current.handleUndo())

        expect(showToast.error).toHaveBeenCalledWith(
          `This action could not be undone and was removed from history: ${error}`,
        )
        expect(showToast.success).not.toHaveBeenCalled()
        expect(userIds(stacks().undoStack)).toEqual([['ada']])
        expect(stacks().redoStack).toEqual([])
        expect(invalidated).toEqual([])

        await act(() => result.current.handleUndo())

        expect(showToast.success).toHaveBeenCalledWith('Restored 1 member (Ctrl+Y to redo)')
        expect(stacks().undoStack).toEqual([])
        expect(userIds(stacks().redoStack)).toEqual([['ada']])
      },
    )

    it.each([
      [401, 'Unauthorized'],
      [429, 'Too many requests. Please try again in 1 minute.'],
      [500, 'Internal server error'],
      [502, 'Bad gateway'],
    ])('%i is not that: the entry stays on top for a retry', async (status, error) => {
      removedAdaThenBob(status, error)
      const { result } = renderUndo(P1)

      await act(() => result.current.handleUndo())

      expect(showToast.error).toHaveBeenCalledWith(`Failed to undo: ${error}`)
      expect(userIds(stacks().undoStack)).toEqual([['ada'], ['bob']])
      expect(stacks().redoStack).toEqual([])
    })

    it('a network error is not that either', async () => {
      useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
      useAdminUndoStore.getState().pushMemberRemove('p1', [member('bob')])
      mockApiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
      const { result } = renderUndo(P1)

      await act(() => result.current.handleUndo())

      expect(showToast.error).toHaveBeenCalledWith('Failed to undo: could not reach the server')
      expect(userIds(stacks().undoStack)).toEqual([['ada'], ['bob']])
    })

    it('is removed from the redo stack by a redo', async () => {
      useAdminUndoStore.getState().pushMemberAdd('p1', [member('ada')])
      useAdminUndoStore.getState().pushMemberAdd('p1', [member('bob')])
      const { result } = renderUndo(P1)
      await act(() => result.current.handleUndo())
      await act(() => result.current.handleUndo())
      expect(userIds(stacks().redoStack)).toEqual([['bob'], ['ada']])
      mockApiFetch.mockImplementation(async (_, init) =>
        JSON.parse(String(init?.body)).userId === 'ada'
          ? json({ error: 'User not found' }, 404)
          : json({ id: 'm-bob-2' }),
      )

      await act(() => result.current.handleRedo())

      expect(showToast.error).toHaveBeenCalledWith(
        'This action could not be redone and was removed from history: User not found',
      )
      expect(userIds(stacks().redoStack)).toEqual([['bob']])
      expect(stacks().undoStack).toEqual([])

      await act(() => result.current.handleRedo())
      expect(userIds(stacks().undoStack)).toEqual([['bob']])
    })

    it('keeps the parts of a bulk entry that were applied or can be retried', async () => {
      useAdminUndoStore
        .getState()
        .pushMemberRemove('p1', [member('ada'), member('bob'), member('cyd')])
      mockApiFetch.mockImplementation(async (_, init) => {
        const { userId } = JSON.parse(String(init?.body))
        if (userId === 'bob') return json({ error: 'User not found' }, 404)
        if (userId === 'cyd') return json({ error: 'Internal server error' }, 500)
        return json({ id: 'm-ada-2' })
      })
      const { result } = renderUndo(P1)

      await act(() => result.current.handleUndo())

      expect(userIds(stacks().undoStack)).toEqual([['cyd']])
      expect(userIds(stacks().redoStack)).toEqual([['ada']])
      expect(showToast.error).toHaveBeenCalledWith(
        '1 of 3 members could not be undone and was removed from history: User not found',
      )
    })

    it('keeps the applied part of a bulk entry when the rest is removed', async () => {
      useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada'), member('bob')])
      mockApiFetch.mockImplementation(async (_, init) =>
        JSON.parse(String(init?.body)).userId === 'bob'
          ? json({ error: 'Cannot add disabled user to project' }, 400)
          : json({ id: 'm-ada-2' }),
      )
      const { result } = renderUndo(P1)

      await act(() => result.current.handleUndo())

      expect(stacks().undoStack).toEqual([])
      expect(userIds(stacks().redoStack)).toEqual([['ada']])
      // Not a success toast: part of the entry is gone
      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(
        '1 of 2 members could not be undone and was removed from history: Cannot add disabled user to project',
      )
      expect(invalidated).toContain('members/project/p1')
    })
  })

  it('refreshes the member lists of the project and the user pages after a change', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
    const { result } = renderUndo(P1)

    await act(() => result.current.handleUndo())

    expect(invalidated).toEqual([
      'members/project/p1',
      'roles/project/p1',
      'available-users/project/p1',
      'user',
      'admin/user',
    ])
    expect(showToast.success).toHaveBeenCalledWith('Restored 1 member (Ctrl+Y to redo)')
  })

  it('refreshes nothing when nothing was applied', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
    mockApiFetch.mockImplementation(async () => json({ error: 'Forbidden' }, 403))
    const { result } = renderUndo(P1)

    await act(() => result.current.handleUndo())

    expect(invalidated).toEqual([])
  })

  it('takes the most recent entry in scope, wherever it is on the stack', async () => {
    const store = useAdminUndoStore.getState()
    store.pushMemberRemove('p1', [member('ada')])
    store.pushMemberRemove('p1', [member('bob')])
    store.pushMemberRemove('p2', [member('cyd', 'p2')])
    const { result } = renderUndo(P1)

    await act(() => result.current.handleUndo())
    expect(userIds(stacks().undoStack)).toEqual([['ada'], ['cyd']])
    expect(userIds(stacks().redoStack)).toEqual([['bob']])

    await act(() => result.current.handleUndo())
    expect(userIds(stacks().undoStack)).toEqual([['cyd']])
    expect(userIds(stacks().redoStack)).toEqual([['bob'], ['ada']])

    // Redo follows the same order back
    await act(() => result.current.handleRedo())
    expect(userIds(stacks().redoStack)).toEqual([['bob']])
  })

  it("a user's page applies that user's entries in any project, and no one else's", async () => {
    const store = useAdminUndoStore.getState()
    store.pushMemberRemove('p1', [member('ada')])
    store.pushMemberRemove('p2', [member('ada', 'p2')])
    store.pushMemberRemove('p2', [member('bob', 'p2')])
    const { result } = renderUndo({ kind: 'user', userId: 'ada' })

    await act(() => result.current.handleUndo())
    await act(() => result.current.handleUndo())
    await act(() => result.current.handleUndo())

    expect(mockApiFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/projects/p2/members',
      '/api/projects/p1/members',
    ])
    expect(userIds(stacks().undoStack)).toEqual([['bob']])
  })

  it('does nothing while the scope is not known', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
    const before = stacks()
    const { result } = renderUndo(null)

    await act(() => result.current.handleUndo())
    await act(() => result.current.handleRedo())

    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(stacks()).toEqual(before)
  })

  it('sends the tab id of this tab unless one is given', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('bob')])

    const implicit = renderUndo(P1)
    await act(() => implicit.result.current.handleUndo())
    const explicit = renderUndo(P1, 'tab-given')
    await act(() => explicit.result.current.handleUndo())

    const tabIds = mockApiFetch.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('X-Tab-Id'),
    )
    expect(tabIds).toEqual(['tab-from-realtime', 'tab-given'])
  })

  it('applies one entry at a time: a second undo waits for the first to finish', async () => {
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('ada')])
    useAdminUndoStore.getState().pushMemberRemove('p1', [member('bob')])
    let finish: (response: Response) => void = () => {}
    mockApiFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    const { result } = renderUndo(P1)

    let first: Promise<void> = Promise.resolve()
    await act(async () => {
      first = result.current.handleUndo()
      // key repeat: the same shortcut again while the request is in flight
      await result.current.handleUndo()
    })

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    expect(userIds(stacks().undoStack)).toEqual([['ada']])

    await act(async () => {
      finish(json({ id: 'm-bob-2' }))
      await first
    })
    await act(() => result.current.handleUndo())
    expect(mockApiFetch).toHaveBeenCalledTimes(2)
    expect(stacks().undoStack).toEqual([])
  })
})

describe('useAdminUndoShortcuts', () => {
  const onUndo = vi.fn()
  const onRedo = vi.fn()
  /** Stands in for the app-wide ticket undo handler */
  const appWide = vi.fn()

  beforeEach(() => {
    window.addEventListener('keydown', appWide)
  })
  afterEach(() => {
    window.removeEventListener('keydown', appWide)
  })

  const press = (init: KeyboardEventInit, target: Element = document.body) =>
    fireEvent.keyDown(target, init)

  it.each([
    ['Ctrl+Z', { key: 'z', ctrlKey: true }, 'undo'],
    ['Cmd+Z', { key: 'z', metaKey: true }, 'undo'],
    ['Ctrl+Y', { key: 'y', ctrlKey: true }, 'redo'],
    ['Ctrl+Shift+Z', { key: 'Z', ctrlKey: true, shiftKey: true }, 'redo'],
    ['Cmd+Shift+Z', { key: 'Z', metaKey: true, shiftKey: true }, 'redo'],
  ])('%s runs %s here and nowhere else', (_, init, expected) => {
    renderHook(() => useAdminUndoShortcuts(onUndo, onRedo))

    const notPrevented = press(init)

    expect(onUndo).toHaveBeenCalledTimes(expected === 'undo' ? 1 : 0)
    expect(onRedo).toHaveBeenCalledTimes(expected === 'redo' ? 1 : 0)
    expect(notPrevented).toBe(false)
    expect(appWide).not.toHaveBeenCalled()
  })

  it('leaves other keys to everyone else', () => {
    renderHook(() => useAdminUndoShortcuts(onUndo, onRedo))

    press({ key: 'z' })
    press({ key: 'a', ctrlKey: true })
    press({ key: 'Escape' })

    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()
    expect(appWide).toHaveBeenCalledTimes(3)
  })

  it('leaves the shortcut to a text field that has the focus', () => {
    renderHook(() => useAdminUndoShortcuts(onUndo, onRedo))
    const field = document.createElement('textarea')
    document.body.appendChild(field)

    const notPrevented = press({ key: 'z', ctrlKey: true }, field)
    field.remove()

    expect(onUndo).not.toHaveBeenCalled()
    expect(notPrevented).toBe(true)
  })

  it('does not listen while disabled, and stops listening when the page goes away', () => {
    const disabled = renderHook(() => useAdminUndoShortcuts(onUndo, onRedo, false))
    press({ key: 'z', ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
    expect(appWide).toHaveBeenCalledTimes(1)
    disabled.unmount()

    const enabled = renderHook(() => useAdminUndoShortcuts(onUndo, onRedo))
    enabled.unmount()
    press({ key: 'z', ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
    expect(appWide).toHaveBeenCalledTimes(2)
  })
})
