'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useRef } from 'react'
import { useProjectsStore } from '@/stores/projects-store'

/**
 * Keeps a project page on its project.
 *
 * A project page finds its project by the key in the URL. When that key stops
 * naming a project of the list, either the project was given another key
 * (in this tab's edit dialog or settings, in another tab, or by someone else)
 * or it is gone (deleted, or the user was removed from it) or never existed.
 * The page follows a renamed project to the same view under its new key, and
 * leaves for the dashboard otherwise.
 *
 * The project is remembered by id while the page shows it: the key in the URL
 * is the very thing that changed.
 *
 * @param project the project the URL names, if the list has one
 * @param view the page's path below the project: `board`, `backlog`,
 *   `settings/labels`, ...
 */
export function useProjectPageRedirect(project: { id: string } | undefined, view: string): void {
  const router = useRouter()
  const projectsLoading = useProjectsStore((state) => state.isLoading)
  const getProject = useProjectsStore((state) => state.getProject)

  const shownProjectId = useRef<string | null>(null)
  useEffect(() => {
    if (project) shownProjectId.current = project.id
  }, [project])

  useEffect(() => {
    if (projectsLoading || project) return
    const renamed = shownProjectId.current ? getProject(shownProjectId.current) : undefined
    router.replace(renamed ? `/projects/${renamed.key}/${view}` : '/')
  }, [projectsLoading, project, getProject, view, router])
}
