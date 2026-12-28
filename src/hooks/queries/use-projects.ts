'use client'

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { getTabId } from '@/hooks/use-realtime'
import {
  getDataProvider,
  type ProjectDetail,
  type ProjectSummary as ProviderProjectSummary,
} from '@/lib/data-provider'
import { forgetProjects, pruneProjectCaches } from '@/lib/project-cache'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { type ProjectSummary, useProjectsStore } from '@/stores/projects-store'

/** A project as the store holds it now, with its position, to restore it if a request fails. */
function snapshotStoreProject(id: string): { project: ProjectSummary; index: number } | null {
  const { projects } = useProjectsStore.getState()
  const index = projects.findIndex((project) => project.id === id)
  return index === -1 ? null : { project: projects[index], index }
}

export const projectKeys = {
  all: ['projects'] as const,
  detail: (id: string) => ['projects', id] as const,
}

export type { ProjectDetail }

/**
 * Fetch a single project's details (including board settings).
 *
 * Through the data provider, like every other read: in demo mode there is no
 * server to ask, and the answer comes from the browser's storage.
 */
export function useProjectDetail(projectKey: string) {
  return useQuery<ProjectDetail>({
    queryKey: projectKeys.detail(projectKey),
    queryFn: () => getDataProvider(getTabId()).getProjectDetail(projectKey),
    staleTime: 1000 * 60, // 1 minute
  })
}

/**
 * Fetch all projects for the current user and sync with Zustand store
 */
export function useProjects() {
  const queryClient = useQueryClient()
  const setProjects = useProjectsStore((s) => s.setProjects)
  const setLoading = useProjectsStore((s) => s.setLoading)
  const setError = useProjectsStore((s) => s.setError)

  const query = useQuery<ProviderProjectSummary[], Error, ProjectSummary[]>({
    queryKey: projectKeys.all,
    queryFn: async () => {
      const provider = getDataProvider(getTabId())
      return provider.getProjects()
    },
    select: (data) => data as ProjectSummary[],
    staleTime: 1000 * 60, // 1 minute
  })

  // Sync with Zustand store
  useEffect(() => {
    if (query.data) {
      setProjects(query.data)
    }
  }, [query.data, setProjects])

  // A project that left the list (the user was removed from it, or it was
  // deleted) must not keep its tickets in the persisted stores, in the query
  // cache or on the undo stacks. Only a settled
  // list counts: while a refetch is running the list on hand may be one step
  // behind, e.g. missing the project this tab has just created.
  const boardHydrated = useBoardStore((s) => s._hasHydrated)
  useEffect(() => {
    if (query.data && !query.isFetching && boardHydrated) {
      pruneProjectCaches(query.data, queryClient)
    }
  }, [query.data, query.isFetching, boardHydrated, queryClient])

  useEffect(() => {
    setLoading(query.isLoading)
  }, [query.isLoading, setLoading])

  useEffect(() => {
    if (query.error) {
      setError(query.error.message)
    }
  }, [query.error, setError])

  return query
}

/**
 * Create a new project
 */
export function useCreateProject() {
  const queryClient = useQueryClient()
  const addProject = useProjectsStore((s) => s.addProject)
  const removeProject = useProjectsStore((s) => s.removeProject)

  return useMutation({
    mutationFn: async (data: {
      name: string
      key: string
      color: string
      description?: string
    }) => {
      const provider = getDataProvider(getTabId())
      return provider.createProject(data)
    },
    onMutate: async (data) => {
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: projectKeys.all })

      // Snapshot previous value
      const previousProjects = queryClient.getQueryData<ProjectSummary[]>(projectKeys.all)

      // Optimistic update with temp ID
      const tempProject: ProjectSummary = {
        id: `temp-${Date.now()}`,
        ...data,
        role: 'owner',
      }
      addProject(tempProject)

      return { previousProjects, tempProject }
    },
    onError: (err, _, context) => {
      // Rollback on error
      if (context?.tempProject) {
        removeProject(context.tempProject.id)
      }
      showToast.error(err.message)
    },
    onSuccess: (newProject, _, context) => {
      // Replace temp project with real one
      if (context?.tempProject) {
        removeProject(context.tempProject.id)
        addProject(newProject as ProjectSummary)
      }
      showToast.success('Project created')
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: projectKeys.all })
    },
  })
}

/**
 * Update a project
 *
 * The store is updated at once and put back if the request fails, except
 * when the request changes the project key: that request is applied as a
 * whole only once the server has accepted it. Pages find their project by
 * the key in the URL, so a key that changes in the store sends them away
 * from the project (see `ProjectSettingsShell`), and a refused change (the
 * key is taken) would leave the user on another page than the form it failed in.
 *
 * @param options.optimistic `false` applies every request only once the
 *   server has accepted it. For a form that shows the store's project (the
 *   General settings tab): the store taking on the new values and then the
 *   old ones again, when the save is refused, would reset the form to the old
 *   ones and lose what was typed.
 */
export function useUpdateProject(options: { optimistic?: boolean } = {}) {
  const optimisticAllowed = options.optimistic ?? true
  const queryClient = useQueryClient()
  const updateProjectInStore = useProjectsStore((s) => s.updateProject)
  const restoreProjectInStore = useProjectsStore((s) => s.restoreProject)

  return useMutation({
    mutationFn: async ({
      id,
      ...data
    }: {
      id: string
      name?: string
      key?: string
      color?: string
      description?: string | null
      showAddColumnButton?: boolean | null
    }) => {
      const provider = getDataProvider(getTabId())
      return provider.updateProject(id, data)
    },
    onMutate: async ({ id, ...data }) => {
      await queryClient.cancelQueries({ queryKey: projectKeys.all })

      const previousProjects = queryClient.getQueryData<ProjectSummary[]>(projectKeys.all)
      const optimistic = optimisticAllowed && data.key === undefined
      const inStore = optimistic ? snapshotStoreProject(id) : null

      // Optimistic update, unless the key changes (see above)
      if (optimistic) updateProjectInStore(id, data)

      return { previousProjects, inStore, optimistic }
    },
    onError: (err, _, context) => {
      if (context?.previousProjects) {
        queryClient.setQueryData(projectKeys.all, context.previousProjects)
      }
      // The store was changed directly, so it has to be changed back directly:
      // the refetch below returns the list the cache already has, and a list
      // that did not change does not re-sync the store
      if (context?.inStore) {
        restoreProjectInStore(context.inStore.project, context.inStore.index)
      }
      showToast.error(err.message)
    },
    onSuccess: (_, { id, ...data }, context) => {
      if (!context?.optimistic) updateProjectInStore(id, data)
      // The cached list has to say the same as the store. Every component
      // that calls useProjects() writes that list to the store when it
      // mounts, and until the refetch below has answered it would write the
      // old values back: after a change of the key, the page the user is sent
      // to (under the new key) then finds no project and leaves again.
      const saved = Object.fromEntries(
        Object.entries(data).filter(([, value]) => value !== undefined),
      )
      queryClient.setQueryData<ProviderProjectSummary[]>(projectKeys.all, (list) =>
        list?.map((project) => (project.id === id ? { ...project, ...saved } : project)),
      )
      showToast.success('Project updated')
    },
    onSettled: (_, __, variables) => {
      queryClient.invalidateQueries({ queryKey: projectKeys.all })
      // Also invalidate the project detail cache
      if (variables?.id) {
        queryClient.invalidateQueries({ queryKey: projectKeys.detail(variables.id) })
      }
    },
  })
}

/**
 * Delete a project
 *
 * The project leaves the store only once the server has deleted it. A page
 * that shows the project leaves for the dashboard when it is gone from the
 * store, and a refused deletion (wrong confirmation password) must not do that.
 */
export function useDeleteProject() {
  const queryClient = useQueryClient()
  const removeProject = useProjectsStore((s) => s.removeProject)

  return useMutation({
    mutationFn: async ({
      id,
      confirmPassword,
      totpCode,
      isRecoveryCode,
    }: {
      id: string
      confirmPassword?: string
      totpCode?: string
      isRecoveryCode?: boolean
    }) => {
      const provider = getDataProvider(getTabId())
      const reauth = confirmPassword ? { confirmPassword, totpCode, isRecoveryCode } : undefined
      await provider.deleteProject(id, reauth)
      return { success: true }
    },
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: projectKeys.all })
    },
    onError: (err) => {
      showToast.error(err.message)
    },
    onSuccess: (_, { id }) => {
      const key = snapshotStoreProject(id)?.project.key
      removeProject(id)
      // The project is gone: so are its cached board, its query results and
      // the undo entries that could only fail now
      forgetProjects([{ id, key }], queryClient)
      showToast.success('Project deleted')
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: projectKeys.all })
    },
  })
}
