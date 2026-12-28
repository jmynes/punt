/**
 * Undo / redo on the admin Users page: a request that fails must not be
 * reported as a success, and its entry must stay where it was so it can be
 * retried.
 *
 * The requests carry no credentials and no flag about them (PUNT-456). When
 * the server wants the admin's password confirmed first, that is not an
 * error: the entry stays, and the hook says so by resolving to true.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { isAdminUserChangeInFlight, patchAdminUser } from '@/lib/admin-user-requests'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { type UserSnapshot, useAdminUndoStore } from '@/stores/admin-undo-store'
import { useAdminUserUndo } from '../use-admin-user-undo'

vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn() },
}))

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
const cyd: UserSnapshot = { ...ada, id: 'u3', username: 'cyd', name: 'Cyd' }

const ok = (body: unknown = {}) => new Response(JSON.stringify(body), { status: 200 })
const failure = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status })

let invalidateQueries: ReturnType<typeof vi.spyOn>

function renderUndo() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(() => useAdminUserUndo('tab-1'), { wrapper })
}

const stacks = () => {
  const { undoStack, redoStack } = useAdminUndoStore.getState()
  return { undoStack, redoStack }
}

/** Usernames of the user action at `index` of a stack. */
const usernames = (stack: ReturnType<typeof stacks>['undoStack'], index = 0) => {
  const action = stack[index]
  return action && 'users' in action ? action.users.map((u) => u.username) : null
}

/** Answer each PATCH by the username in its URL. */
function respondByUser(responses: Record<string, () => Response | Promise<Response>>) {
  mockApiFetch.mockImplementation(async (input) => {
    const username = String(input).split('/').pop() as string
    return responses[username]()
  })
}

describe('useAdminUserUndo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAdminUndoStore.getState().clear()
    mockApiFetch.mockImplementation(async () => ok())
  })

  describe('undo', () => {
    it('applies the reverse change and moves the entry to the redo stack', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      const [url, init] = mockApiFetch.mock.calls[0]
      expect(url).toBe('/api/admin/users/ada')
      expect(init?.method).toBe('PATCH')
      expect(JSON.parse(init?.body as string)).toEqual({ isActive: true })
      expect(showToast.success).toHaveBeenCalledWith('Re-enabled 1 user (Ctrl+Y to redo)')
      expect(showToast.error).not.toHaveBeenCalled()
      expect(stacks().undoStack).toHaveLength(0)
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] })
    })

    it('reports a refused request and removes the entry: it can never be undone', async () => {
      useAdminUndoStore.getState().pushUserMakeAdmin([ada])
      mockApiFetch.mockImplementation(async () =>
        failure(400, 'Cannot remove or disable the last system administrator'),
      )
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(
        'This action could not be undone and was removed from history: Cannot remove or disable the last system administrator',
      )
      expect(stacks().undoStack).toHaveLength(0)
      expect(stacks().redoStack).toHaveLength(0)
    })

    it.each([
      [401, 'Unauthorized'],
      [429, 'Too many requests. Please try again in 5 minutes.'],
      [500, 'Internal server error'],
    ])('treats a %i answer as a failure that can be retried', async (status, error) => {
      useAdminUndoStore.getState().pushUserEnable([ada])
      mockApiFetch.mockImplementation(async () => failure(status, error))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(`Failed to undo: ${error}`)
      expect(usernames(stacks().undoStack)).toEqual(['ada'])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('reports a network error and keeps the entry on the undo stack', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      mockApiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith('Failed to undo: could not reach the server')
      expect(usernames(stacks().undoStack)).toEqual(['ada'])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('copes with an error answer that is not JSON', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      mockApiFetch.mockImplementation(async () => new Response('Bad gateway', { status: 502 }))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.error).toHaveBeenCalledWith('Failed to undo: request failed (502)')
      expect(usernames(stacks().undoStack)).toEqual(['ada'])
    })

    it('can be retried after a failure', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      mockApiFetch.mockImplementationOnce(async () => failure(500, 'Internal server error'))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())
      await act(() => result.current.handleUndo())

      expect(mockApiFetch).toHaveBeenCalledTimes(2)
      expect(showToast.success).toHaveBeenCalledTimes(1)
      expect(stacks().undoStack).toHaveLength(0)
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
    })

    it('leaves older entries below the one that failed', async () => {
      useAdminUndoStore.getState().pushUserDisable([bob])
      useAdminUndoStore.getState().pushUserMakeAdmin([ada])
      mockApiFetch.mockImplementation(async () => failure(500, 'Internal server error'))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(stacks().undoStack.map((action) => action.type)).toEqual([
        'userDisable',
        'userMakeAdmin',
      ])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('an entry whose user is gone does not block the older entries', async () => {
      useAdminUndoStore.getState().pushUserDisable([bob])
      useAdminUndoStore.getState().pushUserMakeAdmin([ada])
      respondByUser({ ada: () => failure(404, 'User not found'), bob: () => ok() })
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.error).toHaveBeenCalledWith(
        'This action could not be undone and was removed from history: User not found',
      )
      expect(stacks().undoStack.map((action) => action.type)).toEqual(['userDisable'])
      expect(stacks().redoStack).toHaveLength(0)

      await act(() => result.current.handleUndo())

      expect(showToast.success).toHaveBeenCalledWith('Re-enabled 1 user (Ctrl+Y to redo)')
      expect(stacks().undoStack).toHaveLength(0)
      expect(usernames(stacks().redoStack)).toEqual(['bob'])
    })

    it('splits a bulk entry: applied users can be redone, failed users retried', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      respondByUser({
        ada: () => ok(),
        bob: () => failure(500, 'Internal server error'),
        cyd: () => ok(),
      })
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(
        'Failed to undo for 1 of 3 users: Internal server error',
      )
      // Nothing lost, nothing duplicated
      expect(stacks().undoStack).toHaveLength(1)
      expect(stacks().redoStack).toHaveLength(1)
      expect(usernames(stacks().undoStack)).toEqual(['bob'])
      expect(usernames(stacks().redoStack)).toEqual(['ada', 'cyd'])
      expect(stacks().undoStack[0].type).toBe('userDisable')
      expect(stacks().redoStack[0].type).toBe('userDisable')
      // The users that did change must be refetched
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['admin', 'users'] })
    })

    it('keeps a bulk entry whole when every request fails', async () => {
      useAdminUndoStore.getState().pushUserRemoveAdmin([ada, bob])
      const entry = stacks().undoStack[0]
      mockApiFetch.mockImplementation(async () => failure(500, 'Internal server error'))
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(showToast.error).toHaveBeenCalledWith(
        'Failed to undo for 2 of 2 users: Internal server error',
      )
      expect(stacks().undoStack).toEqual([entry])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('sends the membership changes back when undoing "Make admin"', async () => {
      const membershipChanges = { created: ['m1'], promoted: [] }
      useAdminUndoStore.getState().pushUserMakeAdmin([{ ...ada, membershipChanges }])
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
        isSystemAdmin: false,
        revertMemberships: membershipChanges,
      })
    })
  })

  describe('undo of "Remove admin"', () => {
    it('restores the admin flag without re-adding project memberships', async () => {
      useAdminUndoStore.getState().pushUserRemoveAdmin([ada])
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
        isSystemAdmin: true,
        keepMemberships: true,
      })
      expect(showToast.success).toHaveBeenCalledWith('Restored admin to 1 user (Ctrl+Y to redo)')
    })

    it('redo removes admin again with a plain request', async () => {
      useAdminUndoStore.getState().pushUserRemoveAdmin([ada])
      const { result } = renderUndo()
      await act(() => result.current.handleUndo())
      mockApiFetch.mockClear()

      await act(() => result.current.handleRedo())

      expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
        isSystemAdmin: false,
      })
    })

    it('redo of "Make admin" is a full promotion, not a flag-only change', async () => {
      useAdminUndoStore.getState().pushUserMakeAdmin([ada])
      const { result } = renderUndo()
      await act(() => result.current.handleUndo())
      mockApiFetch.mockClear()

      await act(() => result.current.handleRedo())

      expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
        isSystemAdmin: true,
      })
    })
  })

  describe('redo', () => {
    /** Put an entry on the redo stack the way a successful undo does. */
    async function undone(push: () => void) {
      push()
      const rendered = renderUndo()
      await act(() => rendered.result.current.handleUndo())
      vi.clearAllMocks()
      return rendered
    }

    it('applies the change again and moves the entry back to the undo stack', async () => {
      const { result } = await undone(() => useAdminUndoStore.getState().pushUserDisable([ada]))

      await act(() => result.current.handleRedo())

      expect(JSON.parse(mockApiFetch.mock.calls[0][1]?.body as string)).toEqual({
        isActive: false,
      })
      expect(showToast.success).toHaveBeenCalledWith('Re-disabled 1 user (Ctrl+Z to undo)')
      expect(usernames(stacks().undoStack)).toEqual(['ada'])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('reports a failed request and keeps the entry on the redo stack', async () => {
      const { result } = await undone(() => useAdminUndoStore.getState().pushUserDisable([ada]))
      const entry = stacks().redoStack[0]
      mockApiFetch.mockImplementation(async () => failure(500, 'Internal server error'))

      await act(() => result.current.handleRedo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith('Failed to redo: Internal server error')
      expect(stacks().redoStack).toEqual([entry])
      expect(stacks().undoStack).toHaveLength(0)
    })

    it('reports a refused request and removes the entry: it can never be redone', async () => {
      const { result } = await undone(() => useAdminUndoStore.getState().pushUserDisable([ada]))
      mockApiFetch.mockImplementation(async () =>
        failure(403, 'Forbidden: System admin access required'),
      )

      await act(() => result.current.handleRedo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(
        'This action could not be redone and was removed from history: Forbidden: System admin access required',
      )
      expect(stacks().redoStack).toHaveLength(0)
      expect(stacks().undoStack).toHaveLength(0)
    })

    it('reports a network error and keeps the entry on the redo stack', async () => {
      const { result } = await undone(() => useAdminUndoStore.getState().pushUserEnable([ada]))
      mockApiFetch.mockRejectedValue(new TypeError('Failed to fetch'))

      await act(() => result.current.handleRedo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith('Failed to redo: could not reach the server')
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
      expect(stacks().undoStack).toHaveLength(0)
    })

    it('splits a bulk "Make admin": only the users that were promoted can be undone', async () => {
      const { result } = await undone(() =>
        useAdminUndoStore.getState().pushUserMakeAdmin([
          { ...ada, membershipChanges: { created: ['old-a'], promoted: [] } },
          { ...bob, membershipChanges: { created: ['old-b'], promoted: [] } },
          { ...cyd, membershipChanges: { created: ['old-c'], promoted: [] } },
        ]),
      )
      respondByUser({
        ada: () => ok({ membershipChanges: { created: ['new-a'], promoted: [] } }),
        bob: () => failure(500, 'Internal server error'),
        cyd: () => ok({ membershipChanges: { created: ['new-c'], promoted: [] } }),
      })

      await act(() => result.current.handleRedo())

      expect(showToast.success).not.toHaveBeenCalled()
      expect(showToast.error).toHaveBeenCalledWith(
        'Failed to redo for 1 of 3 users: Internal server error',
      )
      const { undoStack, redoStack } = stacks()
      expect(usernames(redoStack)).toEqual(['bob'])
      expect(usernames(undoStack)).toEqual(['ada', 'cyd'])
      // The next undo must revert what this redo created, not the first run
      const reapplied = undoStack[0]
      if (reapplied.type !== 'userMakeAdmin') throw new Error('expected a make-admin action')
      expect(reapplied.users.map((u) => u.membershipChanges?.created)).toEqual([
        ['new-a'],
        ['new-c'],
      ])
    })

    it('records the memberships a redone "Make admin" created', async () => {
      const { result } = await undone(() =>
        useAdminUndoStore
          .getState()
          .pushUserMakeAdmin([{ ...ada, membershipChanges: { created: ['old'], promoted: [] } }]),
      )
      mockApiFetch.mockImplementation(async () =>
        ok({ membershipChanges: { created: ['new'], promoted: [] } }),
      )

      await act(() => result.current.handleRedo())

      const reapplied = stacks().undoStack[0]
      if (reapplied.type !== 'userMakeAdmin') throw new Error('expected a make-admin action')
      expect(reapplied.users[0].membershipChanges).toEqual({ created: ['new'], promoted: [] })
      expect(showToast.success).toHaveBeenCalledWith('Re-granted admin to 1 user (Ctrl+Z to undo)')
    })
  })

  // The stacks are shared with the project Members and Roles tabs and with the
  // user page. The Users page cannot apply their entries, so it must not take them.
  describe('entries of other pages', () => {
    const memberEntry = () =>
      useAdminUndoStore.getState().pushMemberRemove('p1', [
        {
          membershipId: 'm1',
          projectId: 'p1',
          userId: 'u9',
          userName: 'Zed',
          roleId: 'r1',
          roleName: 'Member',
        },
      ])

    it('undo leaves a member entry alone and applies the user entry under it', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      memberEntry()
      const member = stacks().undoStack[1]
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(mockApiFetch).toHaveBeenCalledTimes(1)
      expect(mockApiFetch.mock.calls[0][0]).toBe('/api/admin/users/ada')
      expect(stacks().undoStack).toEqual([member])
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
    })

    it('undo does nothing when only member entries are left', async () => {
      memberEntry()
      const before = stacks()
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())

      expect(mockApiFetch).not.toHaveBeenCalled()
      expect(showToast.success).not.toHaveBeenCalled()
      expect(stacks()).toEqual(before)
    })

    it('redo leaves a member entry alone', async () => {
      memberEntry()
      useAdminUndoStore.getState().undo()
      const before = stacks()
      const { result } = renderUndo()

      await act(() => result.current.handleRedo())

      expect(mockApiFetch).not.toHaveBeenCalled()
      expect(stacks()).toEqual(before)
    })
  })

  describe('when the password has to be confirmed first', () => {
    const reauthRequired = () =>
      new Response(
        JSON.stringify({
          error: 'Password is required to confirm this action',
          reauthRequired: true,
        }),
        { status: 400 },
      )

    it('never sends anything that claims the confirmation can be skipped', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob])
      useAdminUndoStore.getState().pushUserMakeAdmin([cyd])
      const { result } = renderUndo()

      await act(() => result.current.handleUndo())
      await act(() => result.current.handleUndo())
      await act(() => result.current.handleRedo())
      await act(() => result.current.handleRedo())

      expect(mockApiFetch).toHaveBeenCalledTimes(6)
      for (const [, init] of mockApiFetch.mock.calls) {
        const body = JSON.parse(init?.body as string)
        expect(Object.keys(body).filter((key) => /skip|confirm|password|totp/i.test(key))).toEqual(
          [],
        )
      }
    })

    it('resolves to false when the undo went through: nothing to ask', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(false)
      expect(showToast.success).toHaveBeenCalledWith('Re-enabled 3 users (Ctrl+Y to redo)')
    })

    it('keeps the undo entry, reports no error and resolves to true', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      const entry = stacks().undoStack[0]
      mockApiFetch.mockImplementation(async () => reauthRequired())
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(true)
      expect(showToast.error).not.toHaveBeenCalled()
      expect(showToast.success).not.toHaveBeenCalled()
      expect(stacks().undoStack).toEqual([entry])
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('applies the kept entry when undo is called again after the confirmation', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      mockApiFetch.mockImplementation(async () => reauthRequired())
      const { result } = renderUndo()
      await act(() => result.current.handleUndo())
      mockApiFetch.mockImplementation(async () => ok())

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(false)
      expect(showToast.success).toHaveBeenCalledWith('Re-enabled 3 users (Ctrl+Y to redo)')
      expect(stacks().undoStack).toHaveLength(0)
      expect(usernames(stacks().redoStack)).toEqual(['ada', 'bob', 'cyd'])
    })

    it('keeps the redo entry and resolves to true', async () => {
      useAdminUndoStore.getState().pushUserMakeAdmin([ada])
      const { result } = renderUndo()
      await act(() => result.current.handleUndo())
      vi.clearAllMocks()
      const entry = stacks().redoStack[0]
      mockApiFetch.mockImplementation(async () => reauthRequired())

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleRedo()
      })

      expect(needsReauth).toBe(true)
      expect(showToast.error).not.toHaveBeenCalled()
      expect(stacks().redoStack).toEqual([entry])
      expect(stacks().undoStack).toHaveLength(0)
    })

    it('when the confirmation ran out in the middle of a batch: keeps the rest, asks, and loses nothing', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      respondByUser({ ada: () => ok(), bob: () => reauthRequired(), cyd: () => reauthRequired() })
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(true)
      expect(showToast.error).not.toHaveBeenCalled()
      expect(usernames(stacks().undoStack)).toEqual(['bob', 'cyd'])
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
    })

    it('still reports a real error that came with it', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada, bob, cyd])
      respondByUser({
        ada: () => ok(),
        bob: () => reauthRequired(),
        cyd: () => failure(404, 'User not found'),
      })
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(true)
      expect(showToast.error).toHaveBeenCalledWith(
        '1 of 3 users could not be undone and was removed from history: User not found',
      )
      // Cyd is gone for good; Bob only waits for the confirmation and is kept
      expect(usernames(stacks().undoStack)).toEqual(['bob'])
      expect(usernames(stacks().redoStack)).toEqual(['ada'])
    })

    // The server asks for the confirmation with a 400. Any other 400 means the
    // action can no longer be applied and its entry is dropped; this one must
    // never be, or an expired confirmation would cost the admin their history.
    it('with no valid confirmation: keeps every entry, then undoes them all once confirmed', async () => {
      useAdminUndoStore.getState().pushUserMakeAdmin([cyd])
      useAdminUndoStore.getState().pushUserDisable([ada, bob])
      const before = stacks()
      mockApiFetch.mockImplementation(async () => reauthRequired())
      const { result } = renderUndo()

      // Ctrl+Z, more than once, while the server keeps asking
      for (let press = 0; press < 3; press++) {
        let needsReauth: boolean | undefined
        await act(async () => {
          needsReauth = await result.current.handleUndo()
        })
        expect(needsReauth).toBe(true)
      }

      expect(stacks()).toEqual(before)
      expect(showToast.error).not.toHaveBeenCalled()
      expect(showToast.success).not.toHaveBeenCalled()

      // The password has been confirmed: the same requests now pass
      mockApiFetch.mockClear()
      mockApiFetch.mockImplementation(async () => ok())
      await act(() => result.current.handleUndo())
      await act(() => result.current.handleUndo())

      expect(mockApiFetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/admin/users/ada',
        '/api/admin/users/bob',
        '/api/admin/users/cyd',
      ])
      expect(showToast.success).toHaveBeenCalledWith('Re-enabled 2 users (Ctrl+Y to redo)')
      expect(showToast.success).toHaveBeenCalledWith('Removed admin from 1 user (Ctrl+Y to redo)')
      expect(stacks().undoStack).toHaveLength(0)
      expect(stacks().redoStack).toHaveLength(2)
    })

    it.each([
      [401, 'Invalid password'],
      [429, 'Too many requests. Please try again in 14 minutes.'],
    ])('keeps the entry when the server answers %i', async (status, error) => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      const entry = stacks().undoStack[0]
      mockApiFetch.mockImplementation(async () => failure(status, error))
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith(`Failed to undo: ${error}`)
      expect(stacks().undoStack).toEqual([entry])
    })

    it('does not ask for a confirmation because of any other 400, and drops that entry', async () => {
      useAdminUndoStore.getState().pushUserDisable([ada])
      mockApiFetch.mockImplementation(async () => failure(400, 'Invalid request data'))
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith(
        'This action could not be undone and was removed from history: Invalid request data',
      )
      expect(stacks().undoStack).toHaveLength(0)
      expect(stacks().redoStack).toHaveLength(0)
    })

    it('has nothing to ask when there is nothing to undo', async () => {
      const { result } = renderUndo()

      let needsReauth: boolean | undefined
      await act(async () => {
        needsReauth = await result.current.handleUndo()
      })

      expect(needsReauth).toBe(false)
      expect(mockApiFetch).not.toHaveBeenCalled()
    })
  })
})

describe('while a change to a user is still on its way', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useAdminUndoStore.getState().clear()
    mockApiFetch.mockImplementation(async () => ok())
  })

  it.each([
    ['undo', 'handleUndo'],
    ['redo', 'handleRedo'],
  ] as const)('%s does nothing until the answer is in', async (direction, handler) => {
    // The entry before: undo would wrongly apply it, since the change that
    // was just sent has no entry of its own yet
    if (direction === 'undo') useAdminUndoStore.getState().pushUserDisable([ada])
    else {
      useAdminUndoStore.getState().pushUserDisable([ada])
      const first = renderUndo()
      await act(() => first.result.current.handleUndo())
      first.unmount()
    }
    const before = stacks()
    vi.clearAllMocks()

    // The admin disables Bob; the server has not answered
    let answer: (response: Response) => void = () => {}
    mockApiFetch.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    )
    const pending = patchAdminUser(bob, { isActive: false }, 'tab-1')
    expect(isAdminUserChangeInFlight()).toBe(true)
    const { result } = renderUndo()

    let asksForPassword: boolean | undefined
    await act(async () => {
      asksForPassword = await result.current[handler]()
    })

    // Nothing was sent for Ada, nothing moved, nothing was reported
    expect(asksForPassword).toBe(false)
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    expect(String(mockApiFetch.mock.calls[0][0])).toBe('/api/admin/users/bob')
    expect(stacks()).toEqual(before)
    expect(showToast.success).not.toHaveBeenCalled()
    expect(showToast.error).not.toHaveBeenCalled()

    // Once the answer is in, the shortcut works again
    answer(ok())
    await pending
    expect(isAdminUserChangeInFlight()).toBe(false)
    await act(() => result.current[handler]())
    expect(mockApiFetch).toHaveBeenCalledTimes(2)
    expect(String(mockApiFetch.mock.calls[1][0])).toBe('/api/admin/users/ada')
  })

  it('counts a change as answered when the request fails, too', async () => {
    mockApiFetch.mockRejectedValueOnce(new Error('offline'))

    await patchAdminUser(bob, { isActive: false }, 'tab-1')

    expect(isAdminUserChangeInFlight()).toBe(false)
  })
})
