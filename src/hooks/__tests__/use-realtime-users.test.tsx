import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeEventSource } from '@/__tests__/utils/fake-event-source'
import { activityKeys } from '@/hooks/queries/use-activity'
import { commentKeys } from '@/hooks/queries/use-comments'
import { emailVerificationKeys } from '@/hooks/queries/use-email-verification'
import { availableUserKeys, memberKeys } from '@/hooks/queries/use-members'
import { projectKeys, useProjects } from '@/hooks/queries/use-projects'
import { ticketKeys } from '@/hooks/queries/use-tickets'
import { permissionKeys } from '@/hooks/use-permissions'
import { getDataProvider } from '@/lib/data-provider'
import {
  handleUnauthorizedResponse,
  signOutIfSessionRejected,
  signOutToLogin,
} from '@/lib/session-expiry'
import { showToast } from '@/lib/toast'
import { useProjectsStore } from '@/stores/projects-store'
import { getTabId } from '../use-realtime'
import { useRealtimeUsers } from '../use-realtime-users'

const ME = 'user-me'
const SOMEONE_ELSE = 'user-other'
const P = 'p1'
const OTHER_TAB = 'some-other-tab'

const updateSession = vi.fn()
// What useSession() returns; tests replace it to play a session refetch
let session: { data: { user: { id: string } } | null; update: () => void } = {
  data: { user: { id: 'user-me' } },
  update: updateSession,
}
vi.mock('next-auth/react', () => ({
  useSession: () => session,
  signOut: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/session-expiry', () => ({
  signOutToLogin: vi.fn().mockResolvedValue(undefined),
  signOutIfSessionRejected: vi.fn().mockResolvedValue(undefined),
  handleUnauthorizedResponse: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const project = {
  id: P,
  name: 'Punt Development',
  key: 'PUNT',
  color: '#f59e0b',
  description: null,
}

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

// One client per test (created in beforeEach); the wrapper is a module-level
// component so React keeps a stable identity for it.
let queryClient: QueryClient

function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

/** Mount useRealtimeUsers and return what the handler invalidated. */
function connect() {
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  renderHook(() => useRealtimeUsers(true), { wrapper: Wrapper })
  const source = FakeEventSource.latest()
  act(() => source.emit({ type: 'connected', listenerId: ME }))
  return {
    source,
    queryClient,
    invalidated: () => invalidate.mock.calls.map(([filters]) => filters?.queryKey),
  }
}

const memberEvent = (
  type: 'member.added' | 'member.removed' | 'member.role.updated' | 'member.overrides.updated',
  targetUserId: string,
  tabId: string | undefined = OTHER_TAB,
) => ({
  type,
  memberId: 'm1',
  targetUserId,
  projectId: P,
  userId: 'admin-1',
  tabId,
  timestamp: 1,
})

const userEvent = (userId: string, changes?: Record<string, unknown>) => ({
  type: 'user.updated',
  userId,
  tabId: OTHER_TAB,
  timestamp: 1,
  changes,
})

beforeEach(() => {
  vi.clearAllMocks()
  FakeEventSource.reset()
  vi.stubGlobal('EventSource', FakeEventSource)
  queryClient = makeClient()
  session = { data: { user: { id: ME } }, update: updateSession }
  useProjectsStore.setState({ projects: [project as never], isLoading: false, error: null })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useRealtimeUsers', () => {
  it('subscribes to the user event stream', () => {
    const { source } = connect()
    expect(source.url).toBe('/api/users/events')
  })

  describe('one connection per tab', () => {
    // Each open stream takes one of the browser's six connections per host
    it('keeps its connection when the session is refetched', () => {
      const { rerender } = renderHook(() => useRealtimeUsers(true), { wrapper: Wrapper })
      const first = FakeEventSource.latest()

      // next-auth hands out a new session object and a new `update` function
      // every time it refetches the session (on mount, on window focus)
      const laterUpdate = vi.fn()
      session = { data: { user: { id: ME } }, update: laterUpdate }
      rerender()

      expect(FakeEventSource.instances).toHaveLength(1)
      expect(first.readyState).toBe(FakeEventSource.OPEN)
    })

    it('handles events with the session as it is now, not as it was when it connected', () => {
      // Connected before the session had loaded its user
      session = { data: null, update: updateSession }
      const { rerender } = renderHook(() => useRealtimeUsers(true), { wrapper: Wrapper })
      const source = FakeEventSource.latest()
      act(() => source.emit({ type: 'connected', listenerId: ME }))

      const laterUpdate = vi.fn()
      session = { data: { user: { id: ME } }, update: laterUpdate }
      rerender()
      act(() => source.emit(userEvent(ME, { isSystemAdmin: true })))
      act(() => source.emit(userEvent(ME, { sessionInvalidated: true })))

      expect(FakeEventSource.instances).toHaveLength(1)
      expect(laterUpdate).toHaveBeenCalledTimes(1)
      expect(updateSession).not.toHaveBeenCalled()
      expect(signOutToLogin).toHaveBeenCalledTimes(1)
    })

    it('closes the connection when it is disabled and opens one when enabled again', () => {
      const { rerender } = renderHook(({ enabled }) => useRealtimeUsers(enabled), {
        wrapper: Wrapper,
        initialProps: { enabled: true },
      })
      const first = FakeEventSource.latest()

      rerender({ enabled: false })
      expect(first.readyState).toBe(FakeEventSource.CLOSED)

      rerender({ enabled: true })
      expect(FakeEventSource.instances).toHaveLength(2)
    })
  })

  describe("the user's email address (PUNT-501)", () => {
    // Changing and verifying an address are announced without `changes`
    it('a verified address is asked for again, in every open tab', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(userEvent(ME)))

      expect(invalidated()).toEqual([emailVerificationKeys.status])
      expect(updateSession).toHaveBeenCalledTimes(1)
    })

    it("somebody else's is not", () => {
      const { source, invalidated } = connect()

      act(() => source.emit(userEvent('somebody-else')))

      expect(invalidated()).toEqual([])
      expect(updateSession).not.toHaveBeenCalled()
    })
  })

  describe('member events about the current user', () => {
    it("a role change refetches the user's own permissions and project list", () => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent('member.role.updated', ME)))

      expect(invalidated()).toContainEqual(permissionKeys.myPermissions(P))
      expect(invalidated()).toContainEqual(projectKeys.all)
      // unchanged: member list, available users and roles are refreshed too
      expect(invalidated()).toContainEqual(memberKeys.byProject(P))
      expect(invalidated()).toContainEqual(availableUserKeys.byProject(P))
    })

    it('covers permission queries keyed by project key as well as by id', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent('member.role.updated', ME)))

      expect(invalidated()).toContainEqual(permissionKeys.myPermissions('PUNT'))
    })

    it('removal refetches permissions and projects and tells the user', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent('member.removed', ME)))

      expect(invalidated()).toContainEqual(permissionKeys.myPermissions(P))
      expect(invalidated()).toContainEqual(projectKeys.all)
      expect(showToast.info).toHaveBeenCalledTimes(1)
      expect(vi.mocked(showToast.info).mock.calls[0][0]).toContain('Punt Development')
    })

    it('removal takes the project out of the projects store (project pages then redirect home)', async () => {
      const provider = { getProjects: vi.fn().mockResolvedValue([project]) }
      vi.mocked(getDataProvider).mockReturnValue(provider as never)
      renderHook(
        () => {
          useProjects()
          useRealtimeUsers(true)
        },
        { wrapper: Wrapper },
      )
      await waitFor(() => expect(provider.getProjects).toHaveBeenCalledTimes(1))
      expect(useProjectsStore.getState().getProjectByKey('PUNT')).toBeDefined()

      // The server no longer lists the project for this user
      provider.getProjects.mockResolvedValue([])
      act(() => FakeEventSource.latest().emit(memberEvent('member.removed', ME)))

      await waitFor(() =>
        expect(useProjectsStore.getState().getProjectByKey('PUNT')).toBeUndefined(),
      )
    })

    it('says nothing when the membership ended because the project was deleted', () => {
      const { source, invalidated } = connect()

      act(() => source.emit({ ...memberEvent('member.removed', ME), projectDeleted: true }))

      expect(invalidated()).toContainEqual(projectKeys.all)
      expect(showToast.info).not.toHaveBeenCalled()
    })

    it("a change to the user's permission overrides refetches their own permissions", () => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent('member.overrides.updated', ME)))

      expect(invalidated()).toContainEqual(permissionKeys.myPermissions(P))
      expect(invalidated()).toContainEqual(permissionKeys.myPermissions('PUNT'))
      expect(invalidated()).toContainEqual(memberKeys.byProject(P))
      expect(showToast.info).not.toHaveBeenCalled()
    })

    it('being added to a project refetches the project list', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent('member.added', ME)))

      expect(invalidated()).toContainEqual(projectKeys.all)
      expect(invalidated()).toContainEqual(permissionKeys.myPermissions(P))
      expect(showToast.info).not.toHaveBeenCalled()
    })
  })

  describe('member events about somebody else', () => {
    it.each([
      'member.added',
      'member.removed',
      'member.role.updated',
      'member.overrides.updated',
    ] as const)('%s refreshes member data but not own permissions or projects', (type) => {
      const { source, invalidated } = connect()

      act(() => source.emit(memberEvent(type, SOMEONE_ELSE)))

      expect(invalidated()).toContainEqual(memberKeys.byProject(P))
      expect(invalidated()).not.toContainEqual(permissionKeys.myPermissions(P))
      expect(invalidated()).not.toContainEqual(projectKeys.all)
      expect(showToast.info).not.toHaveBeenCalled()
    })
  })

  it('ignores a member event that this tab caused (X-Tab-Id echo)', () => {
    const { source, invalidated } = connect()

    act(() => source.emit(memberEvent('member.removed', ME, getTabId())))

    expect(invalidated()).toEqual([])
    expect(showToast.info).not.toHaveBeenCalled()
  })

  describe('rejected sessions', () => {
    it('signs the current user out when their account is disabled', () => {
      const { source } = connect()

      act(() => source.emit(userEvent(ME, { isActive: false })))

      expect(signOutToLogin).toHaveBeenCalledTimes(1)
    })

    it('signs the current user out when their session is invalidated', () => {
      const { source } = connect()

      act(() => source.emit(userEvent(ME, { sessionInvalidated: true })))

      expect(signOutToLogin).toHaveBeenCalledTimes(1)
    })

    // Switching two-factor on or off signs out every session except the one
    // that did it, and the tabs of that browser share its cookie (PUNT-460)
    it.each([true, false])(
      'asks the server before signing out when two-factor was set to %s',
      (totpEnabled) => {
        const { source, queryClient } = connect()
        queryClient.setQueryData(['admin', 'users', {}], [{ id: ME, totpEnabled: !totpEnabled }])

        act(() => source.emit(userEvent(ME, { totpEnabled, sessionInvalidated: true })))

        expect(signOutIfSessionRejected).toHaveBeenCalledTimes(1)
        expect(signOutToLogin).not.toHaveBeenCalled()
        // A tab that stays also shows the new state
        expect(queryClient.getQueryData(['admin', 'users', {}])).toEqual([{ id: ME, totpEnabled }])
      },
    )

    it('does not ask the server about a two-factor change of another user', () => {
      const { source } = connect()

      act(() =>
        source.emit(userEvent(SOMEONE_ELSE, { totpEnabled: true, sessionInvalidated: true })),
      )

      expect(signOutIfSessionRejected).not.toHaveBeenCalled()
      expect(signOutToLogin).not.toHaveBeenCalled()
    })

    it('ignores the two-factor notice in the tab that made the change (X-Tab-Id echo)', () => {
      const { source } = connect()

      act(() =>
        source.emit({
          ...userEvent(ME, { totpEnabled: true, sessionInvalidated: true }),
          tabId: getTabId(),
        }),
      )

      expect(signOutIfSessionRejected).not.toHaveBeenCalled()
      expect(signOutToLogin).not.toHaveBeenCalled()
    })

    it('signs out without asking when the account was disabled as well', () => {
      const { source } = connect()

      act(() =>
        source.emit(
          userEvent(ME, { totpEnabled: false, isActive: false, sessionInvalidated: true }),
        ),
      )

      expect(signOutToLogin).toHaveBeenCalledTimes(1)
      expect(signOutIfSessionRejected).not.toHaveBeenCalled()
    })

    it('does not sign out when another user is disabled or the current user is re-enabled', () => {
      const { source } = connect()

      act(() => source.emit(userEvent(SOMEONE_ELSE, { isActive: false })))
      act(() => source.emit(userEvent(SOMEONE_ELSE, { sessionInvalidated: true })))
      act(() => source.emit(userEvent(ME, { isActive: true })))

      expect(signOutToLogin).not.toHaveBeenCalled()
    })

    it('checks the session when the event stream fails (the server may have answered 401)', () => {
      const { source } = connect()

      act(() => source.fail())

      expect(handleUnauthorizedResponse).toHaveBeenCalledWith('/api/users/events')
    })
  })

  describe('role events', () => {
    const roleEvent = (type: string, projectId = P, tabId: string | undefined = OTHER_TAB) => ({
      type,
      projectId,
      roleId: 'r1',
      userId: 'admin-1',
      tabId,
      timestamp: 1,
    })

    // What a role grants (role.updated, reset to defaults) and where it ranks
    // (role.reordered) decide what its members may do. The sidebar shows the
    // project's settings links on every page, so this cannot wait for the
    // per-project stream that only project pages open.
    it.each(['role.updated', 'role.created', 'role.deleted', 'role.reordered'])(
      "%s refetches the user's own permissions in that project",
      (type) => {
        const { source, invalidated } = connect()

        act(() => source.emit(roleEvent(type)))

        expect(invalidated()).toContainEqual(permissionKeys.myPermissions(P))
        expect(invalidated()).toContainEqual(permissionKeys.myPermissions('PUNT'))
      },
    )

    it('still refetches own permissions when this tab made the change', () => {
      // Nothing else updates the editor's own permissions, e.g. an Admin
      // editing the Admin role. Only the cached role list is skipped as an echo.
      const { source, invalidated } = connect()

      act(() => source.emit(roleEvent('role.updated', P, getTabId())))

      expect(invalidated()).toEqual([
        permissionKeys.myPermissions(P),
        permissionKeys.myPermissions('PUNT'),
      ])
    })

    it('leaves the session, the project list and other caches alone', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(roleEvent('role.updated', 'some-other-project')))

      expect(invalidated()).toEqual([permissionKeys.myPermissions('some-other-project')])
      expect(updateSession).not.toHaveBeenCalled()
      expect(showToast.info).not.toHaveBeenCalled()
    })
  })

  describe("the current user's system admin flag", () => {
    it.each([true, false])(
      'isSystemAdmin: %s refreshes the session and everything derived from it',
      (isSystemAdmin) => {
        const { source, invalidated } = connect()

        act(() => source.emit(userEvent(ME, { isSystemAdmin })))

        // The session carries the flag (useIsSystemAdmin, admin navigation)
        expect(updateSession).toHaveBeenCalledTimes(1)
        // Promotion adds the user to every project; either way the project list
        // and the per-project permissions (which include isSystemAdmin) change
        expect(invalidated()).toContainEqual(projectKeys.all)
        expect(invalidated()).toContainEqual(['permissions'])
        expect(signOutToLogin).not.toHaveBeenCalled()
      },
    )

    it("does not refresh the session for another user's admin flag", () => {
      const { source, invalidated } = connect()

      act(() => source.emit(userEvent(SOMEONE_ELSE, { isSystemAdmin: true })))

      expect(updateSession).not.toHaveBeenCalled()
      expect(invalidated()).not.toContainEqual(projectKeys.all)
      expect(invalidated()).not.toContainEqual(['permissions'])
    })
  })

  describe('a profile change (name, avatar) of somebody the user works with', () => {
    const summary = (id: string, name: string) => ({
      id,
      username: id,
      name,
      email: null,
      avatar: null,
      avatarColor: null,
    })
    const member = (projectId: string, userId: string) => ({
      id: `${projectId}-${userId}`,
      userId,
      projectId,
      roleId: 'role-1',
      user: summary(userId, userId),
      role: { id: 'role-1', name: 'Member', position: 2 },
    })
    const ticket = (id: string, creatorId: string, assigneeId: string | null) => ({
      id,
      title: id,
      creator: summary(creatorId, creatorId),
      assignee: assigneeId ? summary(assigneeId, assigneeId) : null,
      watchers: [],
    })

    /** Cache what a tab that has visited two projects holds. */
    function seedCaches(client: QueryClient) {
      // Project P: the renamed user is a member, an assignee and a commenter
      client.setQueryData(memberKeys.byProject(P), [member(P, ME), member(P, SOMEONE_ELSE)])
      client.setQueryData(['project', P, 'members'], [summary(ME, ME), summary(SOMEONE_ELSE, 'x')])
      client.setQueryData(ticketKeys.byProject(P), [
        ticket('t1', ME, SOMEONE_ELSE),
        ticket('t2', ME, null),
      ])
      client.setQueryData(commentKeys.forTicket(P, 't2'), [
        { id: 'c1', content: 'hello', author: summary(SOMEONE_ELSE, 'x') },
      ])
      client.setQueryData(activityKeys.forTicket(P, 't2'), {
        pages: [{ entries: [{ id: 'a1', action: 'created', user: summary(SOMEONE_ELSE, 'x') }] }],
        pageParams: [undefined],
      })
      // Project p2: the renamed user does not appear anywhere
      client.setQueryData(memberKeys.byProject('p2'), [member('p2', ME), member('p2', 'u3')])
      client.setQueryData(['project', 'p2', 'members'], [summary(ME, ME), summary('u3', 'u3')])
      client.setQueryData(ticketKeys.byProject('p2'), [ticket('t9', ME, 'u3')])
      client.setQueryData(commentKeys.forTicket(P, 't1'), [
        { id: 'c2', content: 'hello', author: summary(ME, ME) },
      ])
      // Nothing about people
      client.setQueryData(projectKeys.all, [project])
    }

    const SHOWING_THE_USER = [
      memberKeys.byProject(P),
      ['project', P, 'members'],
      ticketKeys.byProject(P),
      commentKeys.forTicket(P, 't2'),
      activityKeys.forTicket(P, 't2'),
    ]
    const NOT_SHOWING_THE_USER = [
      memberKeys.byProject('p2'),
      ['project', 'p2', 'members'],
      ticketKeys.byProject('p2'),
      commentKeys.forTicket(P, 't1'),
      projectKeys.all,
    ]
    const stale = (client: QueryClient, keys: ReadonlyArray<readonly unknown[]>) =>
      keys.filter((queryKey) => client.getQueryState(queryKey)?.isInvalidated)

    it.each<[string, Record<string, unknown>]>([
      ['a new name', { name: 'New Name' }],
      ['a new avatar', { avatar: '/uploads/avatars/new.webp' }],
      ['a removed avatar', { avatar: null }],
      ['a new avatar colour', { avatarColor: '#112233' }],
    ])('%s refetches the queries that show that user, and only those', (_label, changes) => {
      const { source, queryClient } = connect()
      seedCaches(queryClient)

      act(() => source.emit(userEvent(SOMEONE_ELSE, changes)))

      expect(stale(queryClient, SHOWING_THE_USER)).toEqual(SHOWING_THE_USER)
      expect(stale(queryClient, NOT_SHOWING_THE_USER)).toEqual([])
    })

    it('refetches nothing for a change that is not shown with the user', () => {
      const { source, queryClient } = connect()
      seedCaches(queryClient)

      act(() => source.emit(userEvent(SOMEONE_ELSE, { totpEnabled: true })))
      act(() => source.emit(userEvent(SOMEONE_ELSE, { isSystemAdmin: true })))

      expect(stale(queryClient, [...SHOWING_THE_USER, ...NOT_SHOWING_THE_USER])).toEqual([])
    })

    it("does not refresh the session for another user's name or avatar", () => {
      const { source } = connect()

      act(() => source.emit(userEvent(SOMEONE_ELSE, { name: 'New Name' })))
      act(() => source.emit(userEvent(SOMEONE_ELSE, { avatar: '/uploads/avatars/new.webp' })))
      act(() => source.emit(userEvent(SOMEONE_ELSE, { avatarColor: '#112233' })))

      expect(updateSession).not.toHaveBeenCalled()
    })

    it.each<[string, Record<string, unknown>]>([
      ['name', { name: 'New Name' }],
      ['avatar', { avatar: null }],
      ['avatar colour', { avatarColor: '#112233' }],
    ])(
      "refreshes the session for the current user's own %s, changed in another tab",
      (_label, changes) => {
        const { source, queryClient } = connect()
        seedCaches(queryClient)

        act(() => source.emit(userEvent(ME, changes)))

        expect(updateSession).toHaveBeenCalledTimes(1)
        // ...and the lists that show the current user
        expect(stale(queryClient, [memberKeys.byProject('p2')])).toEqual([
          memberKeys.byProject('p2'),
        ])
      },
    )

    it('refetches the lists in the tab that made the change, which nothing else updates', () => {
      const { source, queryClient } = connect()
      seedCaches(queryClient)

      act(() => source.emit({ ...userEvent(ME, { name: 'New Name' }), tabId: getTabId() }))

      expect(stale(queryClient, [memberKeys.byProject(P)])).toEqual([memberKeys.byProject(P)])
      // That tab already refreshed its own session
      expect(updateSession).not.toHaveBeenCalled()
    })
  })

  describe('the admin user list', () => {
    it("is patched in place with another user's changes", () => {
      const { source, queryClient } = connect()
      queryClient.setQueryData(
        ['admin', 'users', {}],
        [
          { id: SOMEONE_ELSE, isActive: true, name: 'Old', avatar: null },
          { id: 'u3', isActive: true, name: 'Three', avatar: null },
        ],
      )

      act(() => source.emit(userEvent(SOMEONE_ELSE, { isActive: false })))
      act(() => source.emit(userEvent(SOMEONE_ELSE, { name: 'New', avatar: '/a.webp' })))

      expect(queryClient.getQueryData(['admin', 'users', {}])).toEqual([
        { id: SOMEONE_ELSE, isActive: false, name: 'New', avatar: '/a.webp' },
        { id: 'u3', isActive: true, name: 'Three', avatar: null },
      ])
      // Patched, so it is not fetched again
      expect(queryClient.getQueryState(['admin', 'users', {}])?.isInvalidated).toBe(false)
    })
  })
})
