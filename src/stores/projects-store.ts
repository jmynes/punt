import { create } from 'zustand'
import { logger } from '@/lib/logger'

export interface ProjectSummary {
  id: string
  name: string
  key: string
  color: string
  description?: string | null
  role?: string
  _count?: {
    tickets: number
    members: number
  }
}

interface ProjectsState {
  projects: ProjectSummary[]
  isLoading: boolean
  error: string | null

  // Sync from server (called by React Query)
  setProjects: (projects: ProjectSummary[]) => void
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void

  // Local operations (optimistic updates, will be synced by React Query)
  addProject: (project: ProjectSummary) => void
  updateProject: (id: string, updates: Partial<Omit<ProjectSummary, 'id'>>) => void
  removeProject: (id: string) => void
  // Take back an optimistic update or removal that the server refused:
  // `project` as it was, at the position it had in the list
  restoreProject: (project: ProjectSummary, index: number) => void

  // Getters
  getProject: (id: string) => ProjectSummary | undefined
  getProjectByKey: (key: string) => ProjectSummary | undefined
}

/** True when two summaries show the same project with the same field values. */
function isSameProject(a: ProjectSummary, b: ProjectSummary): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.key === b.key &&
    a.color === b.color &&
    (a.description ?? null) === (b.description ?? null) &&
    a.role === b.role &&
    a._count?.tickets === b._count?.tickets &&
    a._count?.members === b._count?.members
  )
}

export const useProjectsStore = create<ProjectsState>()((set, get) => ({
  projects: [],
  isLoading: true,
  error: null,

  setProjects: (projects) => {
    const { projects: current, isLoading, error } = get()
    // Skip the update when the store already says what the server says. Every
    // component that calls useProjects() syncs the same list, so without this
    // a page load sets the store dozens of times (PUNT-249). The comparison
    // has to look at the fields, not only the ids: a project renamed in
    // another tab arrives as the same ids with a different name.
    if (
      !isLoading &&
      error === null &&
      (current === projects ||
        (current.length === projects.length &&
          current.every((project, index) => isSameProject(project, projects[index]))))
    ) {
      return
    }
    logger.debug('Setting projects from server', { count: projects.length })
    set({ projects, isLoading: false, error: null })
  },

  setLoading: (isLoading) => set({ isLoading }),

  setError: (error) => set({ error, isLoading: false }),

  addProject: (project) => {
    logger.info('Adding project (optimistic)', { projectId: project.id, name: project.name })
    set((state) => ({
      projects: [...state.projects, project],
    }))
  },

  updateProject: (id, updates) => {
    logger.info('Updating project (optimistic)', { projectId: id, updates })
    // A field passed as `undefined` means "not changed". Spreading it would
    // overwrite the stored value (e.g. erase the key, which makes the project
    // unfindable by key and sends the settings page back to the dashboard).
    const definedUpdates = Object.fromEntries(
      Object.entries(updates).filter(([, value]) => value !== undefined),
    )
    set((state) => ({
      projects: state.projects.map((p) => (p.id === id ? { ...p, ...definedUpdates } : p)),
    }))
  },

  removeProject: (id) => {
    logger.info('Removing project (optimistic)', { projectId: id })
    set((state) => ({
      projects: state.projects.filter((p) => p.id !== id),
    }))
  },

  restoreProject: (project, index) => {
    logger.info('Restoring project (request failed)', { projectId: project.id })
    set((state) => {
      if (state.projects.some((p) => p.id === project.id)) {
        return { projects: state.projects.map((p) => (p.id === project.id ? project : p)) }
      }
      const projects = [...state.projects]
      projects.splice(Math.min(Math.max(index, 0), projects.length), 0, project)
      return { projects }
    })
  },

  getProject: (id) => {
    return get().projects.find((p) => p.id === id)
  },

  getProjectByKey: (key) => {
    return get().projects.find((p) => p.key?.toLowerCase() === key.toLowerCase())
  },
}))
