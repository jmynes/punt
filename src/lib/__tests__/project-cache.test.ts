import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { activityKeys } from '@/hooks/queries/use-activity'
import { attachmentKeys } from '@/hooks/queries/use-attachments'
import { burndownKeys } from '@/hooks/queries/use-burndown'
import { chatKeys } from '@/hooks/queries/use-chat-sessions'
import { commentKeys } from '@/hooks/queries/use-comments'
import { labelKeys } from '@/hooks/queries/use-labels'
import { availableUserKeys, memberKeys } from '@/hooks/queries/use-members'
import { projectKeys } from '@/hooks/queries/use-projects'
import { repositoryKeys } from '@/hooks/queries/use-repository'
import { roleKeys } from '@/hooks/queries/use-roles'
import { sprintKeys } from '@/hooks/queries/use-sprints'
import { ticketLinkKeys } from '@/hooks/queries/use-ticket-links'
import { columnKeys, ticketKeys } from '@/hooks/queries/use-tickets'
import { permissionKeys } from '@/hooks/use-permissions'
import { clearProjectCaches, forgetProjects, pruneProjectCaches } from '@/lib/project-cache'
import { useAdminUndoStore } from '@/stores/admin-undo-store'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets } from '@/types'

function columns(projectId: string): ColumnWithTickets[] {
  return [
    {
      id: `${projectId}-todo`,
      name: 'To Do',
      icon: null,
      color: null,
      order: 0,
      projectId,
      tickets: [createMockTicket({ id: `${projectId}-t1`, projectId })],
    },
    {
      id: `${projectId}-done`,
      name: 'Done',
      icon: null,
      color: null,
      order: 1,
      projectId,
      tickets: [],
    },
  ]
}

/** The state last written to localStorage under `name` (localStorage is a mock in tests). */
function persisted(name: string) {
  const writes = vi.mocked(localStorage.setItem).mock.calls.filter(([key]) => key === name)
  const last = writes.at(-1)
  return last ? JSON.parse(last[1]).state : null
}

const persistedBoard = () => persisted('punt-board-storage') as { projects: object } | null

beforeEach(() => {
  // also forgets the project list the previous test pruned against
  clearProjectCaches()
  useUndoStore.setState({ undoStack: [], redoStack: [] })
  useAdminUndoStore.getState().clear()
  useBoardStore.setState({
    projects: { p1: columns('p1'), p2: columns('p2') },
    collapsedColumns: { 'p1-done': true, 'p2-done': true },
    columnSorts: { 'p1-todo': 'priority-desc', 'p2-todo': 'due-date-asc' },
    searchQueries: { p1: 'bug', p2: 'feature' },
    _hasHydrated: true,
  })
  vi.mocked(localStorage.setItem).mockClear()
})

describe('pruneProjectCaches', () => {
  it('drops the cached board of a project that is no longer in the list', () => {
    const removed = pruneProjectCaches([{ id: 'p1' }])

    expect(removed).toEqual(['p2'])
    expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1'])
    // and from localStorage, where it would otherwise outlive the membership
    expect(Object.keys(persistedBoard()?.projects ?? {})).toEqual(['p1'])
  })

  it("drops the removed project's per-column settings and search", () => {
    pruneProjectCaches([{ id: 'p1' }])

    const board = useBoardStore.getState()
    expect(board.collapsedColumns).toEqual({ 'p1-done': true })
    expect(board.columnSorts).toEqual({ 'p1-todo': 'priority-desc' })
    expect(board.searchQueries).toEqual({ p1: 'bug' })
  })

  it('changes nothing when every cached project is still in the list', () => {
    const before = useBoardStore.getState().projects

    expect(pruneProjectCaches([{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }])).toEqual([])

    expect(useBoardStore.getState().projects).toBe(before)
  })

  it('drops a project that only has a search cached', () => {
    useBoardStore.setState({ projects: { p1: columns('p1') } })

    expect(pruneProjectCaches([{ id: 'p1' }])).toEqual(['p2'])

    expect(useBoardStore.getState().searchQueries).toEqual({ p1: 'bug' })
  })

  it('waits for the board store to load from localStorage', () => {
    // Pruning an empty, not yet hydrated store would do nothing, and the
    // hydration that follows would bring the stale project back
    useBoardStore.setState({ _hasHydrated: false })

    expect(pruneProjectCaches([])).toEqual([])

    expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1', 'p2'])
  })
})

describe('clearProjectCaches', () => {
  it('drops every cached project (sign-out)', () => {
    clearProjectCaches()

    const board = useBoardStore.getState()
    expect(board.projects).toEqual({})
    expect(board.searchQueries).toEqual({})
    expect(persistedBoard()?.projects).toEqual({})
  })

  it('leaves no project data in the backlog settings: they hold none', () => {
    // The backlog store persists view settings only (columns, sort, filter
    // buttons); a ticket order per project is not among them any more
    useBacklogStore.getState().setShowSubtasks(false)

    const settings = persisted('punt-backlog-config')
    expect(JSON.stringify(settings)).not.toMatch(/p1|p2/)
    expect(settings).not.toHaveProperty('backlogOrder')
  })

  it('keeps preferences that are not project data', () => {
    const columnsBefore = useBacklogStore.getState().columns
    const sortBefore = useBacklogStore.getState().sort

    clearProjectCaches()

    expect(useBacklogStore.getState().columns).toBe(columnsBefore)
    expect(useBacklogStore.getState().sort).toBe(sortBefore)
  })
})

// What a tab holds in memory about a project: React Query results, ticket
// undo entries and admin (member) undo entries. None of it is persisted, but
// it outlives the project until the page is reloaded.
describe('in-memory data of a project that is gone', () => {
  const P1 = { id: 'p1', key: 'ONE' }
  const P2 = { id: 'p2', key: 'TWO' }

  function seededQueryClient() {
    const queryClient = new QueryClient()
    for (const project of [P1, P2]) {
      queryClient.setQueryData(['tickets', 'project', project.id], [{ id: `${project.id}-t1` }])
      queryClient.setQueryData(['members', 'project', project.id], [])
      queryClient.setQueryData(['projects', project.id], { id: project.id })
      // pages ask by key until the project list has loaded
      queryClient.setQueryData(['sprints', 'project', project.key], [])
      queryClient.setQueryData(['repository', project.key.toLowerCase()], {})
      queryClient.setQueryData(['comments', project.id, `${project.id}-t1`], [])
    }
    queryClient.setQueryData(['projects'], [P1, P2])
    queryClient.setQueryData(['admin', 'users'], [])
    return queryClient
  }

  /** Every cached query key, joined with slashes. */
  const cachedKeys = (queryClient: QueryClient) =>
    queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey.join('/'))
      .sort()

  function seedUndoStacks() {
    const undo = useUndoStore.getState()
    undo.pushDeleted('p1', createMockTicket({ id: 'p1-t1', projectId: 'p1' }), 'p1-todo')
    undo.pushDeleted('p2', createMockTicket({ id: 'p2-t1', projectId: 'p2' }), 'p2-todo')
    // recorded under the key: the page had not resolved the id yet
    undo.pushDeleted('two', createMockTicket({ id: 'p2-t2', projectId: 'p2' }), 'p2-todo')
    undo.pushRedo({
      action: { type: 'delete', tickets: [] },
      timestamp: 1,
      projectId: 'p2',
    })

    const admin = useAdminUndoStore.getState()
    const member = (projectId: string) => ({
      membershipId: `${projectId}-m1`,
      projectId,
      userId: 'u1',
      userName: 'Ada',
      roleId: 'r1',
      roleName: 'Member',
    })
    admin.pushMemberRemove('p1', [member('p1')])
    admin.pushMemberRemove('p2', [member('p2')])
    admin.pushBulkMemberRoleChange('p2', [])
    admin.pushMemberRoleChange({
      membershipId: 'p2-m1',
      projectId: 'p2',
      targetUserId: 'u1',
      userName: 'Ada',
      previousRoleId: 'r1',
      previousRoleName: 'Member',
      newRoleId: 'r2',
      newRoleName: 'Admin',
    })
    admin.pushUserDisable([])
  }

  const undoProjects = () => ({
    undo: useUndoStore.getState().undoStack.map((entry) => entry.projectId),
    redo: useUndoStore.getState().redoStack.map((entry) => entry.projectId),
  })
  const adminUndoTypes = () =>
    useAdminUndoStore
      .getState()
      .undoStack.map((action) =>
        'projectId' in action
          ? `${action.type}:${action.projectId}`
          : action.type === 'memberRoleChange'
            ? `${action.type}:${action.member.projectId}`
            : action.type,
      )

  describe('forgetProjects', () => {
    it("removes the project's queries and keeps every other one", () => {
      const queryClient = seededQueryClient()

      forgetProjects([P2], queryClient)

      expect(cachedKeys(queryClient)).toEqual([
        'admin/users',
        'comments/p1/p1-t1',
        'members/project/p1',
        'projects',
        'projects/p1',
        'repository/one',
        'sprints/project/ONE',
        'tickets/project/p1',
      ])
    })

    // The project is looked for where each kind of key carries it, not
    // anywhere in the key: a project key is a word like any other, and
    // "USERS", "ME" or "PROJECT" also appear in keys as words.
    describe('a project whose key is a word that query keys use', () => {
      const unrelated: unknown[][] = [
        ['admin', 'users'],
        ['admin', 'users', '', 'name', 'asc', 'all', '', ''],
        ['admin', 'user', 'ada', 'available-projects'],
        ['admin', 'agents'],
        ['admin', 'settings', 'roles'],
        ['agents', 'me'],
        ['user', 'ada'],
        ['dashboard', 'stats'],
        ['version', 'local'],
        ['chat-sessions', 'detail', 's1'],
        ['chat-sessions', 'list', undefined],
        ['tickets', 'project', 'p1'],
        ['tickets', 'search', 'p1', 'users'],
        ['tickets', 'sprintHistory', 'p1', 't1'],
        ['roles', 'defaults', 'p1'],
        ['permissions', 'my', 'p1'],
        ['ticketLinks', 'project', 'p1', 'ticket', 't1'],
        ['labels', 'project', 'p1', 'label', 'l1', 'tickets'],
        ['project', 'p1', 'members'],
        ['projects'],
      ]

      it.each([
        'USERS',
        'ME',
        'USER',
        'AGENTS',
        'ROLES',
        'STATS',
        'LOCAL',
        'DETAIL',
        'LIST',
        'MY',
        'SEARCH',
        'DEFAULTS',
        'TICKET',
        'TICKETS',
        'LABEL',
        'MEMBERS',
        'ADA',
        'ASC',
      ])('keeps the queries of other things when project %s is deleted', (key) => {
        const queryClient = new QueryClient()
        for (const queryKey of unrelated) queryClient.setQueryData(queryKey, [])
        const before = cachedKeys(queryClient)

        forgetProjects([{ id: 'p9', key }], queryClient)

        expect(cachedKeys(queryClient)).toEqual(before)
      })

      it.each(['PROJECT', 'SETTINGS', 'ACTIVE'])(
        'keeps them when project %s is deleted, apart from sprint queries',
        (key) => {
          const queryClient = new QueryClient()
          for (const queryKey of unrelated) queryClient.setQueryData(queryKey, [])
          // ['sprints', 'settings', x] reads as the settings of project x and
          // as sprint x of the project keyed "settings": both are dropped
          queryClient.setQueryData(['sprints', key.toLowerCase(), 'p1'], [])
          queryClient.setQueryData(['sprints', 'p1', 's1'], {})
          const before = cachedKeys(queryClient)

          forgetProjects([{ id: 'p9', key }], queryClient)

          expect(cachedKeys(queryClient)).toEqual(
            before.filter((queryKey) => queryKey !== `sprints/${key.toLowerCase()}/p1`),
          )
        },
      )

      it('still removes the queries of that project, by id and by key', () => {
        const queryClient = new QueryClient()
        const own: unknown[][] = [
          ['tickets', 'project', 'p9'],
          ['tickets', 'project', 'users'],
          ['repository', 'USERS'],
          ['projects', 'Users'],
          ['sprints', 'settings', 'users'],
          ['sprints', 'users', 's1'],
        ]
        for (const queryKey of [...own, ...unrelated]) queryClient.setQueryData(queryKey, [])

        forgetProjects([{ id: 'p9', key: 'USERS' }], queryClient)

        expect(cachedKeys(queryClient)).toEqual(
          unrelated.map((queryKey) => queryKey.join('/')).sort(),
        )
      })
    })

    it('removes every kind of query the app keeps for a project', () => {
      // Built by the key factories the hooks use, for a project asked by id
      // and by the key from the URL
      const keysOf = (project: string): (readonly unknown[])[] => [
        projectKeys.detail(project),
        ['project', project, 'members'],
        ticketKeys.byProject(project),
        ticketKeys.detail(project, 't1'),
        ticketKeys.search(project, 'bug'),
        ticketKeys.sprintHistory(project, 't1'),
        columnKeys.byProject(project),
        labelKeys.byProject(project),
        labelKeys.byProjectWithCounts(project),
        labelKeys.ticketsByLabel(project, 'l1'),
        memberKeys.byProject(project),
        memberKeys.single(project, 'm1'),
        [...availableUserKeys.byProject(project), 'ad'],
        roleKeys.byProject(project),
        roleKeys.single(project, 'r1'),
        roleKeys.defaults(project),
        sprintKeys.byProject(project),
        sprintKeys.detail(project, 's1'),
        sprintKeys.active(project),
        sprintKeys.settings(project),
        sprintKeys.nextNumber(project),
        burndownKeys.bySprint(project, 's1', 'points'),
        ticketLinkKeys.byTicket(project, 't1'),
        permissionKeys.myPermissions(project),
        chatKeys.list(project),
        repositoryKeys.detail(project),
        commentKeys.forTicket(project, 't1'),
        attachmentKeys.forTicket(project, 't1'),
        activityKeys.forTicket(project, 't1'),
      ]
      const queryClient = new QueryClient()
      const kept = keysOf('p1')
      for (const queryKey of [...kept, ...keysOf('p2'), ...keysOf('two')]) {
        queryClient.setQueryData(queryKey, [])
      }

      forgetProjects([P2], queryClient)

      expect(cachedKeys(queryClient)).toEqual(kept.map((queryKey) => queryKey.join('/')).sort())
    })

    it('removes a kind of query it does not know when the key names the project anywhere', () => {
      // A query family added later is dropped rather than left behind
      const queryClient = new QueryClient()
      queryClient.setQueryData(['milestones', 'by-project', 'p2', 'open'], [])
      queryClient.setQueryData(['milestones', 'by-project', 'p1', 'open'], [])
      queryClient.setQueryData([{ scope: 'milestones' }, 'p2'], [])
      queryClient.setQueryData([{ scope: 'milestones' }, 'p1'], [])

      forgetProjects([P2], queryClient)

      expect(cachedKeys(queryClient)).toEqual([
        '[object Object]/p1',
        'milestones/by-project/p1/open',
      ])
    })

    it("removes the project's ticket undo and redo entries", () => {
      seedUndoStacks()

      forgetProjects([P2])

      expect(undoProjects()).toEqual({ undo: ['p1'], redo: [] })
    })

    it("removes the project's member undo entries and keeps user entries", () => {
      seedUndoStacks()

      forgetProjects([P2])

      expect(adminUndoTypes()).toEqual(['memberRemove:p1', 'userDisable'])
    })

    it('removes the cached board too', () => {
      forgetProjects([P2])

      expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1'])
    })

    it('does nothing for an empty list', () => {
      const queryClient = seededQueryClient()
      seedUndoStacks()
      const before = cachedKeys(queryClient)

      forgetProjects([], queryClient)

      expect(cachedKeys(queryClient)).toEqual(before)
      expect(undoProjects().undo).toHaveLength(3)
    })
  })

  describe('pruneProjectCaches', () => {
    it('forgets a project that was in the previous list and is not in this one', () => {
      const queryClient = seededQueryClient()
      pruneProjectCaches([P1, P2], queryClient)
      seedUndoStacks()

      const removed = pruneProjectCaches([P1], queryClient)

      expect(removed).toEqual(['p2'])
      expect(cachedKeys(queryClient).filter((key) => /p2|two/i.test(key))).toEqual([])
      expect(cachedKeys(queryClient)).toContain('tickets/project/p1')
      expect(undoProjects()).toEqual({ undo: ['p1'], redo: [] })
      expect(adminUndoTypes()).toEqual(['memberRemove:p1', 'userDisable'])
    })

    it('keeps everything while the list is unchanged', () => {
      const queryClient = seededQueryClient()
      pruneProjectCaches([P1, P2], queryClient)
      seedUndoStacks()
      const before = cachedKeys(queryClient)

      expect(pruneProjectCaches([P1, P2], queryClient)).toEqual([])

      expect(cachedKeys(queryClient)).toEqual(before)
      expect(undoProjects().undo).toHaveLength(3)
      expect(adminUndoTypes()).toHaveLength(5)
    })
  })
})
