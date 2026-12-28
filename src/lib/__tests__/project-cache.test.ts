import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { clearProjectCaches, pruneProjectCaches } from '@/lib/project-cache'
import { useBacklogStore } from '@/stores/backlog-store'
import { useBoardStore } from '@/stores/board-store'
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
  vi.mocked(localStorage.setItem).mockClear()
  useBoardStore.setState({
    projects: { p1: columns('p1'), p2: columns('p2') },
    collapsedColumns: { 'p1-done': true, 'p2-done': true },
    columnSorts: { 'p1-todo': 'priority-desc', 'p2-todo': 'due-date-asc' },
    searchQueries: { p1: 'bug', p2: 'feature' },
    _hasHydrated: true,
  })
  useBacklogStore.setState({ backlogOrder: { p1: ['p1-t1'], p2: ['p2-t1'] } })
})

describe('pruneProjectCaches', () => {
  it('drops the cached board of a project that is no longer in the list', () => {
    const removed = pruneProjectCaches(['p1'])

    expect(removed).toEqual(['p2'])
    expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1'])
    // and from localStorage, where it would otherwise outlive the membership
    expect(Object.keys(persistedBoard()?.projects ?? {})).toEqual(['p1'])
  })

  it("drops the removed project's per-column settings, search and backlog order", () => {
    pruneProjectCaches(['p1'])

    const board = useBoardStore.getState()
    expect(board.collapsedColumns).toEqual({ 'p1-done': true })
    expect(board.columnSorts).toEqual({ 'p1-todo': 'priority-desc' })
    expect(board.searchQueries).toEqual({ p1: 'bug' })
    expect(useBacklogStore.getState().backlogOrder).toEqual({ p1: ['p1-t1'] })
    expect(persistedBacklogOrder()).toEqual({ p1: ['p1-t1'] })
  })

  it('changes nothing when every cached project is still in the list', () => {
    const before = useBoardStore.getState().projects

    expect(pruneProjectCaches(['p1', 'p2', 'p3'])).toEqual([])

    expect(useBoardStore.getState().projects).toBe(before)
    expect(useBacklogStore.getState().backlogOrder).toEqual({ p1: ['p1-t1'], p2: ['p2-t1'] })
  })

  it('drops a project that only has a backlog order cached', () => {
    useBoardStore.setState({ projects: { p1: columns('p1') } })

    expect(pruneProjectCaches(['p1'])).toEqual(['p2'])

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
