import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { getDataProvider } from '@/lib/data-provider'
import { HttpError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { useAdminUndoStore } from '@/stores/admin-undo-store'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useUndoStore } from '@/stores/undo-store'
import {
  useCreateProject,
  useDeleteProject,
  useProjectDetail,
  useProjects,
  useUpdateProject,
} from '../use-projects'

vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn() },
}))

const mockGetDataProvider = vi.mocked(getDataProvider)
const mockApiFetch = vi.mocked(apiFetch)

type ProviderFake = {
  getProjects: ReturnType<typeof vi.fn>
  getProjectDetail: ReturnType<typeof vi.fn>
  createProject: ReturnType<typeof vi.fn>
  updateProject: ReturnType<typeof vi.fn>
  deleteProject: ReturnType<typeof vi.fn>
}
let provider: ProviderFake

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  provider = {
    getProjects: vi.fn().mockResolvedValue([]),
    getProjectDetail: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn().mockResolvedValue(undefined),
  }
  mockGetDataProvider.mockReturnValue(provider as never)
  useProjectsStore.setState({ projects: [], isLoading: false, error: null })
})

describe('useProjectDetail', () => {
  it('asks the data provider, which answers from the browser in demo mode: never the API itself', async () => {
    provider.getProjectDetail.mockResolvedValue({ id: 'p1', name: 'P', key: 'PUNT' })

    const { result } = renderHook(() => useProjectDetail('PUNT'), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toMatchObject({ id: 'p1' })
    expect(provider.getProjectDetail).toHaveBeenCalledWith('PUNT')
    // Demo mode has no server: a request here was a 401 in the console on
    // every board and settings page
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('surfaces the error the provider reports, with its status', async () => {
    provider.getProjectDetail.mockRejectedValue(new HttpError(403, 'Nope'))

    const { result } = renderHook(() => useProjectDetail('PUNT'), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe('Nope')
    expect((result.current.error as HttpError).status).toBe(403)
  })
})

describe('useProjects', () => {
  it('fetches via the data provider and syncs the store', async () => {
    provider.getProjects.mockResolvedValue([{ id: 'p1', name: 'P', key: 'P', role: 'owner' }])
    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(provider.getProjects).toHaveBeenCalled()
    await waitFor(() =>
      expect(useProjectsStore.getState().projects.map((p) => p.id)).toEqual(['p1']),
    )
  })

  it('records the error message in the store on failure', async () => {
    provider.getProjects.mockRejectedValue(new Error('boom'))
    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
    await waitFor(() => expect(useProjectsStore.getState().error).toBe('boom'))
  })
})

describe('useCreateProject', () => {
  it('optimistically adds a temp project then replaces it on success', async () => {
    provider.createProject.mockResolvedValue({
      id: 'real-1',
      name: 'New',
      key: 'NEW',
      color: '#fff',
      role: 'owner',
    })
    const { result } = renderHook(() => useCreateProject(), { wrapper })

    result.current.mutate({ name: 'New', key: 'NEW', color: '#fff' })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const ids = useProjectsStore.getState().projects.map((p) => p.id)
    expect(ids).toContain('real-1')
    expect(ids.some((id) => id.startsWith('temp-'))).toBe(false)
    expect(showToast.success).toHaveBeenCalledWith('Project created')
  })

  it('rolls back the optimistic project and toasts on error', async () => {
    provider.createProject.mockRejectedValue(new Error('failed'))
    const { result } = renderHook(() => useCreateProject(), { wrapper })

    result.current.mutate({ name: 'New', key: 'NEW', color: '#fff' })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(useProjectsStore.getState().projects.some((p) => p.id.startsWith('temp-'))).toBe(false)
    expect(showToast.error).toHaveBeenCalledWith('failed')
  })
})

describe('useUpdateProject', () => {
  it('optimistically updates the store and toasts on success', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'Old', key: 'P', color: '#000', role: 'owner' }],
    })
    provider.updateProject.mockResolvedValue({ id: 'p1', name: 'New' })
    const { result } = renderHook(() => useUpdateProject(), { wrapper })

    result.current.mutate({ id: 'p1', name: 'New' })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(useProjectsStore.getState().projects[0].name).toBe('New')
    expect(showToast.success).toHaveBeenCalledWith('Project updated')
  })

  it('keeps the project key when the save passes key: undefined', async () => {
    // Project Settings > General sends `key: undefined` when only the name changed.
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'Old', key: 'P', color: '#000', role: 'owner' }],
    })
    provider.updateProject.mockResolvedValue({ id: 'p1', name: 'New', key: 'P' })
    const { result } = renderHook(() => useUpdateProject(), { wrapper })

    result.current.mutate({ id: 'p1', name: 'New', key: undefined })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(useProjectsStore.getState().projects[0]).toMatchObject({ name: 'New', key: 'P' })
    expect(useProjectsStore.getState().getProjectByKey('P')?.id).toBe('p1')
  })

  it('toasts on error', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'Old', key: 'P', color: '#000', role: 'owner' }],
    })
    provider.updateProject.mockRejectedValue(new Error('nope'))
    const { result } = renderHook(() => useUpdateProject(), { wrapper })

    result.current.mutate({ id: 'p1', name: 'New' })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(showToast.error).toHaveBeenCalledWith('nope')
  })

  it('puts the old values back in the store when the save fails', async () => {
    // As in the app: the sidebar keeps useProjects() mounted. The list the
    // server returns after the failure equals the cached one, so nothing
    // re-syncs the store; the hook has to undo its own optimistic update.
    const saved = { id: 'p1', name: 'Old', key: 'P', color: '#000', role: 'owner' }
    provider.getProjects.mockResolvedValue([saved])
    let refuse: (error: Error) => void = () => {}
    provider.updateProject.mockReturnValue(
      new Promise((_, reject) => {
        refuse = reject
      }),
    )
    const { result } = renderHook(() => ({ list: useProjects(), update: useUpdateProject() }), {
      wrapper,
    })
    await waitFor(() => expect(useProjectsStore.getState().projects).toHaveLength(1))

    result.current.update.mutate({ id: 'p1', name: 'New', color: '#fff', description: 'text' })
    await waitFor(() => expect(useProjectsStore.getState().projects[0].name).toBe('New'))
    refuse(new Error('nope'))

    await waitFor(() => expect(result.current.update.isError).toBe(true))
    await waitFor(() => expect(result.current.list.isFetching).toBe(false))
    expect(useProjectsStore.getState().projects).toEqual([saved])
  })

  // Pages find their project by the key in the URL. A key that changes in the
  // store before the server accepted it makes Project Settings (and the
  // board, backlog, ...) see "no such project" and leave for the dashboard,
  // where a refused change then left the user.
  describe('a change of the project key', () => {
    const saved = { id: 'p1', name: 'Old', key: 'OLD', color: '#000', role: 'owner' }

    function pendingUpdate() {
      let accept: (project: unknown) => void = () => {}
      let refuse: (error: Error) => void = () => {}
      provider.updateProject.mockReturnValue(
        new Promise((resolve, reject) => {
          accept = resolve
          refuse = reject
        }),
      )
      return { accept: (project: unknown) => accept(project), refuse: (e: Error) => refuse(e) }
    }

    it('is not shown before the server has accepted it, and nothing else of the request is', async () => {
      useProjectsStore.setState({ projects: [saved] })
      const request = pendingUpdate()
      const { result } = renderHook(() => useUpdateProject(), { wrapper })

      result.current.mutate({ id: 'p1', name: 'New', key: 'NEW' })
      await waitFor(() => expect(provider.updateProject).toHaveBeenCalled())

      expect(useProjectsStore.getState().projects).toEqual([saved])
      expect(useProjectsStore.getState().getProjectByKey('OLD')?.id).toBe('p1')

      request.accept({ ...saved, name: 'New', key: 'NEW' })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(useProjectsStore.getState().projects[0]).toMatchObject({ name: 'New', key: 'NEW' })
      expect(showToast.success).toHaveBeenCalledWith('Project updated')
    })

    // Every component that calls useProjects() writes the cached list to the
    // store when it mounts. Until the refetch after the rename has answered,
    // that list would still say the old key: a page that mounted in between
    // (the one the rename navigates to) took the key back, and the page found
    // no project under the new key and left for the dashboard.
    it('is not taken back by the cached list while the list is refetched', async () => {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      })
      const shared = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      )
      provider.getProjects.mockResolvedValueOnce([saved])
      const { result } = renderHook(
        () => {
          useProjects()
          return useUpdateProject()
        },
        { wrapper: shared },
      )
      await waitFor(() => expect(useProjectsStore.getState().projects).toEqual([saved]))
      // The refetch that follows the rename does not answer yet
      let answerList: (list: unknown[]) => void = () => {}
      provider.getProjects.mockReturnValue(
        new Promise((resolve) => {
          answerList = resolve
        }),
      )
      provider.updateProject.mockResolvedValue({ ...saved, key: 'NEW' })

      result.current.mutate({ id: 'p1', name: 'Old', key: 'NEW' })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(useProjectsStore.getState().getProjectByKey('NEW')?.id).toBe('p1')

      const keys: string[] = []
      const unsubscribe = useProjectsStore.subscribe((state) => {
        keys.push(state.projects[0]?.key)
      })
      // The page under the new key mounts, with a component that reads the list
      renderHook(() => useProjects(), { wrapper: shared })
      await waitFor(() => expect(provider.getProjects).toHaveBeenCalledTimes(2))

      expect(useProjectsStore.getState().getProjectByKey('NEW')?.id).toBe('p1')
      answerList([{ ...saved, key: 'NEW' }])
      await waitFor(() => expect(queryClient.isFetching()).toBe(0))
      unsubscribe()

      expect(keys.filter((key) => key !== 'NEW')).toEqual([])
      expect(useProjectsStore.getState().getProjectByKey('NEW')?.id).toBe('p1')
    })

    it('leaves the project where it is when the server refuses it', async () => {
      useProjectsStore.setState({ projects: [saved] })
      const request = pendingUpdate()
      const seen: Array<string | undefined> = []
      const unsubscribe = useProjectsStore.subscribe((state) => {
        seen.push(state.getProjectByKey('OLD')?.id)
      })
      const { result } = renderHook(() => useUpdateProject(), { wrapper })

      result.current.mutate({ id: 'p1', name: 'New', key: 'TAKEN' })
      await waitFor(() => expect(provider.updateProject).toHaveBeenCalled())
      request.refuse(new Error('Project key already exists'))
      await waitFor(() => expect(result.current.isError).toBe(true))
      unsubscribe()

      // At no point was the project missing under its key
      expect(seen.every((id) => id === 'p1')).toBe(true)
      expect(useProjectsStore.getState().projects).toEqual([saved])
      expect(showToast.error).toHaveBeenCalledWith('Project key already exists')
    })
  })
})

describe('useDeleteProject', () => {
  it('removes the project and toasts on success', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'P', key: 'P', color: '#000', role: 'owner' }],
    })
    const { result } = renderHook(() => useDeleteProject(), { wrapper })

    result.current.mutate({ id: 'p1' })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(useProjectsStore.getState().projects).toHaveLength(0)
    expect(provider.deleteProject).toHaveBeenCalledWith('p1', undefined)
    expect(showToast.success).toHaveBeenCalledWith('Project deleted')
  })

  it('passes a reauth payload when a confirm password is supplied', async () => {
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'P', key: 'P', color: '#000', role: 'owner' }],
    })
    const { result } = renderHook(() => useDeleteProject(), { wrapper })

    result.current.mutate({ id: 'p1', confirmPassword: 'pw', totpCode: '123456' })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(provider.deleteProject).toHaveBeenCalledWith('p1', {
      confirmPassword: 'pw',
      totpCode: '123456',
      isRecoveryCode: undefined,
    })
  })

  it('toasts the error when deletion fails', async () => {
    // Note: onError restores the React Query cache (setQueryData), not the
    // zustand store directly — the store re-syncs on the next refetch via
    // useProjects. So here we assert the observable error path.
    useProjectsStore.setState({
      projects: [{ id: 'p1', name: 'P', key: 'P', color: '#000', role: 'owner' }],
    })
    provider.deleteProject.mockRejectedValue(new Error('cannot delete'))
    const { result } = renderHook(() => useDeleteProject(), { wrapper })

    result.current.mutate({ id: 'p1' })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(showToast.error).toHaveBeenCalledWith('cannot delete')
  })

  // A project that leaves the store sends the page showing it to the
  // dashboard: it must not leave before the server has deleted it
  it('keeps the project in the store until the server confirms, and when it refuses', async () => {
    const list = [
      { id: 'p1', name: 'One', key: 'ONE', color: '#000', role: 'owner' },
      { id: 'p2', name: 'Two', key: 'TWO', color: '#000', role: 'owner' },
      { id: 'p3', name: 'Three', key: 'THREE', color: '#000', role: 'owner' },
    ]
    provider.getProjects.mockResolvedValue(list)
    let refuse: (error: Error) => void = () => {}
    provider.deleteProject.mockReturnValue(
      new Promise((_, reject) => {
        refuse = reject
      }),
    )
    const { result } = renderHook(() => ({ list: useProjects(), remove: useDeleteProject() }), {
      wrapper,
    })
    await waitFor(() => expect(useProjectsStore.getState().projects).toHaveLength(3))
    const counts: number[] = []
    const unsubscribe = useProjectsStore.subscribe((state) => counts.push(state.projects.length))

    result.current.remove.mutate({ id: 'p2', confirmPassword: 'wrong' })
    await waitFor(() => expect(provider.deleteProject).toHaveBeenCalled())
    expect(useProjectsStore.getState().projects).toEqual(list)
    refuse(new Error('Incorrect password'))

    await waitFor(() => expect(result.current.remove.isError).toBe(true))
    await waitFor(() => expect(result.current.list.isFetching).toBe(false))
    unsubscribe()
    expect(counts.every((count) => count === 3)).toBe(true)
    expect(useProjectsStore.getState().projects).toEqual(list)
    expect(showToast.error).toHaveBeenCalledWith('Incorrect password')
  })

  it('forgets what the tab holds about a deleted project', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    useProjectsStore.setState({
      projects: [
        { id: 'p1', name: 'One', key: 'ONE', color: '#000', role: 'owner' },
        { id: 'p2', name: 'Two', key: 'TWO', color: '#000', role: 'owner' },
      ],
    })
    for (const id of ['p1', 'p2']) {
      queryClient.setQueryData(['tickets', 'project', id], [{ id: `${id}-t1` }])
      queryClient.setQueryData(['members', 'project', id], [])
    }
    queryClient.setQueryData(['sprints', 'project', 'TWO'], [])
    useUndoStore.setState({
      undoStack: [
        { action: { type: 'delete', tickets: [] }, timestamp: 1, projectId: 'p1' },
        { action: { type: 'delete', tickets: [] }, timestamp: 2, projectId: 'p2' },
      ],
      redoStack: [],
    })
    useAdminUndoStore.getState().clear()
    useAdminUndoStore.getState().pushMemberRemove('p2', [])
    useBoardStore.setState({ projects: { p1: [], p2: [] }, _hasHydrated: true })
    const { result } = renderHook(() => useDeleteProject(), { wrapper: sharedWrapper })

    result.current.mutate({ id: 'p2' })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey.join('/'))
    expect(keys.filter((key) => /p2|TWO/.test(key))).toEqual([])
    expect(keys).toContain('tickets/project/p1')
    expect(useUndoStore.getState().undoStack.map((entry) => entry.projectId)).toEqual(['p1'])
    expect(useAdminUndoStore.getState().undoStack).toEqual([])
    expect(Object.keys(useBoardStore.getState().projects)).toEqual(['p1'])
  })

  it('keeps the cached data of a project whose deletion failed', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    useProjectsStore.setState({
      projects: [{ id: 'p2', name: 'Two', key: 'TWO', color: '#000', role: 'owner' }],
    })
    queryClient.setQueryData(['tickets', 'project', 'p2'], [{ id: 'p2-t1' }])
    useUndoStore.setState({
      undoStack: [{ action: { type: 'delete', tickets: [] }, timestamp: 2, projectId: 'p2' }],
      redoStack: [],
    })
    provider.deleteProject.mockRejectedValue(new Error('Incorrect password'))
    const { result } = renderHook(() => useDeleteProject(), { wrapper: sharedWrapper })

    result.current.mutate({ id: 'p2' })
    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(queryClient.getQueryData(['tickets', 'project', 'p2'])).toEqual([{ id: 'p2-t1' }])
    expect(useUndoStore.getState().undoStack).toHaveLength(1)
  })
})

// A project the user was removed from (or that was deleted) disappears from
// GET /api/projects. Its tickets must not stay behind in the persisted board
// store (localStorage key punt-board-storage).
describe('useProjects: cached board data follows the project list', () => {
  const projectA = { id: 'p-a', name: 'A', key: 'AAA', color: '#111111' }
  const projectB = { id: 'p-b', name: 'B', key: 'BBB', color: '#222222' }
  const cachedProjects = () => Object.keys(useBoardStore.getState().projects).sort()

  beforeEach(() => {
    useBoardStore.setState({
      projects: { 'p-a': [], 'p-b': [] },
      collapsedColumns: {},
      columnSorts: {},
      searchQueries: {},
      _hasHydrated: true,
    })
  })

  it('drops the cached board of a project that left the list', async () => {
    provider.getProjects.mockResolvedValue([projectA])

    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    await waitFor(() => expect(cachedProjects()).toEqual(['p-a']))
  })

  it('keeps every cached board while all projects are still listed', async () => {
    provider.getProjects.mockResolvedValue([projectA, projectB])

    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await waitFor(() => expect(useProjectsStore.getState().projects).toHaveLength(2))

    expect(cachedProjects()).toEqual(['p-a', 'p-b'])
  })

  it('keeps the cache when the list could not be loaded', async () => {
    // e.g. offline, or a 401 on the way to the login page: no list is not an empty list
    provider.getProjects.mockRejectedValue(new Error('network'))

    const { result } = renderHook(() => useProjects(), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(cachedProjects()).toEqual(['p-a', 'p-b'])
  })

  it('does not prune against a list that is being refetched', async () => {
    // After creating a project the list on hand is one refetch behind; the new
    // project's board must survive until the fresh list arrives.
    provider.getProjects.mockResolvedValue([projectA, projectB])
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    const { result } = renderHook(() => useProjects(), { wrapper: sharedWrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))

    // A project appears locally (created in this tab) and the list refetch hangs
    const projectC = { id: 'p-c', name: 'C', key: 'CCC', color: '#333333' }
    let finishRefetch: (projects: unknown[]) => void = () => {}
    provider.getProjects.mockReturnValue(
      new Promise((resolve) => {
        finishRefetch = resolve
      }),
    )
    useBoardStore.getState().setColumns('p-c', [])
    void queryClient.invalidateQueries({ queryKey: ['projects'] })
    await waitFor(() => expect(result.current.isFetching).toBe(true))
    // Another component mounts useProjects() while the stale list is on hand
    renderHook(() => useProjects(), { wrapper: sharedWrapper })

    expect(cachedProjects()).toEqual(['p-a', 'p-b', 'p-c'])

    finishRefetch([projectA, projectC])
    await waitFor(() => expect(cachedProjects()).toEqual(['p-a', 'p-c']))
  })
})

describe('useProjects: in-memory data follows the project list', () => {
  const projectA = { id: 'p-a', name: 'A', key: 'AAA', color: '#111111' }
  const projectB = { id: 'p-b', name: 'B', key: 'BBB', color: '#222222' }

  it('forgets the queries and undo entries of a project that left the list', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const sharedWrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    useBoardStore.setState({ projects: {}, searchQueries: {}, _hasHydrated: true })
    provider.getProjects.mockResolvedValue([projectA, projectB])
    const { result } = renderHook(() => useProjects(), { wrapper: sharedWrapper })
    await waitFor(() => expect(useProjectsStore.getState().projects).toHaveLength(2))
    await waitFor(() => expect(result.current.isFetching).toBe(false))

    // The user works in both projects...
    for (const id of ['p-a', 'p-b']) {
      queryClient.setQueryData(['tickets', 'project', id], [{ id: `${id}-t1` }])
    }
    useUndoStore.setState({
      undoStack: [
        { action: { type: 'delete', tickets: [] }, timestamp: 1, projectId: 'p-a' },
        { action: { type: 'delete', tickets: [] }, timestamp: 2, projectId: 'p-b' },
      ],
      redoStack: [],
    })
    useAdminUndoStore.getState().clear()
    useAdminUndoStore.getState().pushMemberRemove('p-b', [])

    // ...and is removed from B (or B is deleted) by someone else
    provider.getProjects.mockResolvedValue([projectA])
    await queryClient.invalidateQueries({ queryKey: ['projects'] })

    await waitFor(() =>
      expect(queryClient.getQueryData(['tickets', 'project', 'p-b'])).toBeUndefined(),
    )
    expect(queryClient.getQueryData(['tickets', 'project', 'p-a'])).toEqual([{ id: 'p-a-t1' }])
    expect(useUndoStore.getState().undoStack.map((entry) => entry.projectId)).toEqual(['p-a'])
    expect(useAdminUndoStore.getState().undoStack).toEqual([])
  })
})
