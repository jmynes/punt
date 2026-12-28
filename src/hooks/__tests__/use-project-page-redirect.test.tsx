/**
 * A project page finds its project by the key in the URL. When the project is
 * given another key (in the sidebar's edit dialog, on the settings page, in
 * another tab or by someone else), the page follows it to the same view under
 * the new key. It used to leave for the dashboard, as it does for a project
 * that is gone.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectsStore } from '@/stores/projects-store'
import { useProjectPageRedirect } from '../use-project-page-redirect'

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn(), back: vi.fn() }),
}))

const project = {
  id: 'project-id-1',
  name: 'Punt Development',
  key: 'PUNT',
  color: '#f59e0b',
  description: null,
}

/** A page at /projects/<urlKey>/<view>, as the board and the backlog look their project up. */
function renderPage(view: string, urlKey = 'PUNT') {
  return renderHook(() => {
    const shown = useProjectsStore((state) => state.getProjectByKey(urlKey))
    useProjectPageRedirect(shown, view)
    return shown
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  useProjectsStore.setState({ projects: [project as never], isLoading: false, error: null })
})

describe('useProjectPageRedirect', () => {
  it.each(['board', 'backlog', 'sprints', 'burndown', 'settings/labels'])(
    'follows a renamed project to /projects/<new key>/%s',
    (view) => {
      renderPage(view)
      expect(replace).not.toHaveBeenCalled()

      act(() => {
        useProjectsStore.setState({ projects: [{ ...project, key: 'NEWKEY' } as never] })
      })

      expect(replace).toHaveBeenCalledTimes(1)
      expect(replace).toHaveBeenCalledWith(`/projects/NEWKEY/${view}`)
    },
  )

  it('follows the project it showed, not another one that took the old place in the list', () => {
    renderPage('board')

    act(() => {
      useProjectsStore.setState({
        projects: [
          { ...project, id: 'project-id-2', key: 'OTHER' } as never,
          { ...project, key: 'MOVED' } as never,
        ],
      })
    })

    expect(replace).toHaveBeenCalledWith('/projects/MOVED/board')
  })

  it('leaves for the dashboard when the project is gone', () => {
    renderPage('board')

    act(() => {
      useProjectsStore.setState({ projects: [] })
    })

    expect(replace).toHaveBeenCalledWith('/')
  })

  it('leaves for the dashboard when the URL names no project of the list', () => {
    renderPage('backlog', 'NOSUCH')

    expect(replace).toHaveBeenCalledWith('/')
  })

  it('stays while the project list is still loading', () => {
    useProjectsStore.setState({ projects: [], isLoading: true })

    renderPage('board')

    expect(replace).not.toHaveBeenCalled()
  })

  it('stays on a project that only changed its name', () => {
    renderPage('board')

    act(() => {
      useProjectsStore.setState({ projects: [{ ...project, name: 'Renamed' } as never] })
    })

    expect(replace).not.toHaveBeenCalled()
  })
})

describe('every project page', () => {
  const pagesRoot = join(process.cwd(), 'src/app/(app)/projects/[projectId]')

  function pageFiles(directory: string): string[] {
    return readdirSync(directory).flatMap((entry) => {
      const path = join(directory, entry)
      if (statSync(path).isDirectory()) return pageFiles(path)
      return entry === 'page.tsx' ? [path] : []
    })
  }

  /** Client pages that find their project by the key in the URL. */
  const pages = pageFiles(pagesRoot)
    .map((path) => ({ name: path.slice(pagesRoot.length + 1), source: readFileSync(path, 'utf8') }))
    .filter((page) => page.source.includes("'use client'"))

  it('is found', () => {
    expect(pages.map((page) => page.name)).toEqual(
      expect.arrayContaining(['board/page.tsx', 'backlog/page.tsx', 'sprints/page.tsx']),
    )
  })

  it.each(pages)('$name follows its project and never sends itself to the dashboard', (page) => {
    // Through the hook itself, or through the settings shell, which uses it
    const follows =
      /useProjectPageRedirect\(project, '[a-z]+'\)/.test(page.source) ||
      page.source.includes('<ProjectSettingsShell')
    expect(follows).toBe(true)
    expect(page.source).not.toMatch(/router\.(replace|push)\(\s*'\/'\s*\)/)
  })

  it('the settings shell follows its project to the same tab', () => {
    const shell = readFileSync(
      join(process.cwd(), 'src/components/projects/settings/project-settings-shell.tsx'),
      'utf8',
    )
    expect(shell).toMatch(/useProjectPageRedirect\(project, `settings\/\$\{tab\}`\)/)
  })
})
