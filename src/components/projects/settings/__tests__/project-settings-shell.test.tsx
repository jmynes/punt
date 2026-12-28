/**
 * The project settings pages hold the project's event stream open. The URL
 * names the project by key; the stream (and everything it invalidates) is
 * keyed by id. Opening it by key first and then again by id, once the project
 * list has loaded, costs a second connection for the same events.
 */

import { act, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRealtime } from '@/hooks/use-realtime'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { ProjectSettingsShell } from '../project-settings-shell'

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }))

vi.mock('next/navigation', () => ({
  useParams: () => ({ projectId: 'PUNT' }),
  useRouter: () => ({ push: vi.fn(), replace, prefetch: vi.fn(), back: vi.fn() }),
  usePathname: () => '/projects/PUNT/settings/general',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/hooks/use-realtime', () => ({ useRealtime: vi.fn(() => 'connected') }))
vi.mock('@/hooks/use-permissions', () => ({
  useMyPermissions: () => ({ permissions: [], isLoading: false }),
  useHasPermission: () => true,
}))
vi.mock('@/hooks/use-tab-cycle-shortcut', () => ({ useTabCycleShortcut: vi.fn() }))
// The tab strip measures itself; it is not under test
vi.mock('@/components/ui/scrollable-tabs', () => ({ ResponsiveTabs: () => null }))

const project = {
  id: 'project-id-1',
  name: 'Punt Development',
  key: 'PUNT',
  color: '#f59e0b',
  description: null,
}

/** The (projectId, enabled) pairs the shell asked a stream for, without repeats. */
function streamRequests(): Array<[string, boolean]> {
  const seen = new Set<string>()
  const requests: Array<[string, boolean]> = []
  for (const [projectId, enabled] of vi.mocked(useRealtime).mock.calls) {
    const key = `${projectId}|${enabled}`
    if (seen.has(key)) continue
    seen.add(key)
    requests.push([projectId, enabled ?? true])
  }
  return requests
}

beforeEach(() => {
  vi.clearAllMocks()
  useBoardStore.setState({ _hasHydrated: true })
  useProjectsStore.setState({ projects: [], isLoading: true, error: null })
})

describe('ProjectSettingsShell', () => {
  it('opens the project stream once, by id, when the project list arrives after the page', () => {
    render(
      <ProjectSettingsShell tab="general">
        <div>content</div>
      </ProjectSettingsShell>,
    )

    // The project is only known by the key in the URL: no stream yet
    expect(streamRequests().filter(([, enabled]) => enabled)).toEqual([])

    act(() => {
      useProjectsStore.setState({ projects: [project as never], isLoading: false })
    })

    expect(streamRequests().filter(([, enabled]) => enabled)).toEqual([['project-id-1', true]])
  })

  it('opens the stream at once when the project is already known', () => {
    useProjectsStore.setState({ projects: [project as never], isLoading: false })

    render(
      <ProjectSettingsShell tab="general">
        <div>content</div>
      </ProjectSettingsShell>,
    )

    expect(streamRequests()).toEqual([['project-id-1', true]])
  })

  describe('when the project of the page is no longer in the list under its key', () => {
    const shell = (tab: string) => (
      <ProjectSettingsShell tab={tab}>
        <div>content</div>
      </ProjectSettingsShell>
    )

    it('follows a project that was renamed to its new key, on the same tab', () => {
      useProjectsStore.setState({ projects: [project as never], isLoading: false })
      render(shell('labels'))
      expect(replace).not.toHaveBeenCalled()

      act(() => {
        useProjectsStore.setState({ projects: [{ ...project, key: 'NEWKEY' } as never] })
      })

      expect(replace).toHaveBeenCalledWith('/projects/NEWKEY/settings/labels')
      expect(replace).not.toHaveBeenCalledWith('/')
    })

    it('leaves for the dashboard when the project is gone', () => {
      useProjectsStore.setState({ projects: [project as never], isLoading: false })
      render(shell('general'))

      act(() => {
        useProjectsStore.setState({ projects: [] })
      })

      expect(replace).toHaveBeenCalledWith('/')
    })

    it('leaves for the dashboard when the URL names no project of the list', () => {
      useProjectsStore.setState({
        projects: [{ ...project, key: 'OTHER' } as never],
        isLoading: false,
      })
      render(shell('general'))

      expect(replace).toHaveBeenCalledWith('/')
    })

    it('stays while the project list is still loading', () => {
      render(shell('general'))

      expect(replace).not.toHaveBeenCalled()
    })
  })
})
