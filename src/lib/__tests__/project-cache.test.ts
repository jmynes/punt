import { QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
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
const persistedBacklogOrder = () =>
  persisted('punt-backlog-config')?.backlogOrder as Record<string, string[]> | undefined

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
  useBacklogStore.setState({ backlogOrder: { p1: ['p1-t1'], p2: ['p2-t1'] } })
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

  it("drops the removed project's per-column settings, search and backlog order", () => {
    pruneProjectCaches([{ id: 'p1' }])

    const board = useBoardStore.getState()
    expect(board.collapsedColumns).toEqual({ 'p1-done': true })
    expect(board.columnSorts).toEqual({ 'p1-todo': 'priority-desc' })
    expect(board.searchQueries).toEqual({ p1: 'bug' })
    expect(useBacklogStore.getState().backlogOrder).toEqual({ p1: ['p1-t1'] })
    expect(persistedBacklogOrder()).toEqual({ p1: ['p1-t1'] })
  })

  it('changes nothing when every cached project is still in the list', () => {
    const before = useBoardStore.getState().projects

    expect(pruneProjectCaches([{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }])).toEqual([])

    expect(useBoardStore.getState().projects).toBe(before)
    expect(useBacklogStore.getState().backlogOrder).toEqual({ p1: ['p1-t1'], p2: ['p2-t1'] })
  })

  it('drops a project that only has a backlog order cached', () => {
    useBoardStore.setState({ projects: { p1: columns('p1') } })

    expect(pruneProjectCaches([{ id: 'p1' }])).toEqual(['p2'])

    expect(useBacklogStore.getState().backlogOrder).toEqual({ p1: ['p1-t1'] })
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
    expect(useBacklogStore.getState().backlogOrder).toEqual({})
    expect(persistedBoard()?.projects).toEqual({})
    expect(persistedBacklogOrder()).toEqual({})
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
