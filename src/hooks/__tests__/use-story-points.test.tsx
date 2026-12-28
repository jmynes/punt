/**
 * useStoryPointScale runs on every board and backlog load, for every user. It
 * used to read the global default from the admin-only GET /api/admin/settings,
 * which answered 403 to everyone who is not a system admin. The default now
 * comes with the project's sprint settings, which any member may read.
 *
 * The data provider is real; only the network (apiFetch) is mocked, and it
 * answers like the server does for an ordinary project member.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { useStoryPointScale } from '../use-story-points'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

const mockApiFetch = vi.mocked(apiFetch)
const PROJECT = 'cmlek4yk1001ccndkyyvnsed8'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

/** The server as a project member who is not a system admin sees it. */
function serveAsMember(sprintSettings: Record<string, unknown>) {
  mockApiFetch.mockImplementation(async (input) => {
    const url = String(input)
    if (url.startsWith('/api/admin/')) {
      return json({ error: 'Forbidden: System admin required' }, 403)
    }
    if (url === `/api/projects/${PROJECT}/sprints/settings`) {
      return json({
        defaultSprintDuration: 14,
        autoCarryOverIncomplete: true,
        doneColumnIds: [],
        defaultStartTime: '09:00',
        defaultEndTime: '17:00',
        ...sprintSettings,
      })
    }
    return json({ error: 'Not found' }, 404)
  })
}

function requestedUrls() {
  return mockApiFetch.mock.calls.map(([input]) => String(input))
}

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

const SYSTEM_DEFAULTS = {
  defaultSprintDuration: 14,
  autoCarryOverIncomplete: true,
  defaultStartTime: '09:00',
  defaultEndTime: '17:00',
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useStoryPointScale', () => {
  it('makes no /api/admin request for a non-admin', async () => {
    serveAsMember({
      storyPointScale: null,
      systemDefaults: { ...SYSTEM_DEFAULTS, storyPointScale: 'fibonacci' },
    })

    renderHook(() => useStoryPointScale(PROJECT), { wrapper })

    await waitFor(() =>
      expect(requestedUrls()).toContain(`/api/projects/${PROJECT}/sprints/settings`),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(requestedUrls().filter((url) => url.startsWith('/api/admin/'))).toEqual([])
    expect(requestedUrls()).toEqual([`/api/projects/${PROJECT}/sprints/settings`])
  })

  it('uses the global default that comes with the sprint settings', async () => {
    serveAsMember({
      storyPointScale: null,
      systemDefaults: { ...SYSTEM_DEFAULTS, storyPointScale: 'fibonacci' },
    })

    const { result } = renderHook(() => useStoryPointScale(PROJECT), { wrapper })

    await waitFor(() => expect(result.current.scale).toBe('fibonacci'))
    expect(result.current.values).toEqual([1, 2, 3, 5, 8, 13])
    expect(result.current.globalScale).toBe('fibonacci')
    expect(result.current.isProjectOverride).toBe(false)
  })

  it('prefers the project override over the global default', async () => {
    serveAsMember({
      storyPointScale: 'sequential',
      systemDefaults: { ...SYSTEM_DEFAULTS, storyPointScale: 'fibonacci' },
    })

    const { result } = renderHook(() => useStoryPointScale(PROJECT), { wrapper })

    await waitFor(() => expect(result.current.isProjectOverride).toBe(true))
    expect(result.current.scale).toBe('sequential')
    expect(result.current.globalScale).toBe('fibonacci')
  })

  it('falls back to sequential while loading and when the server sends no defaults', async () => {
    serveAsMember({ storyPointScale: null })

    const { result } = renderHook(() => useStoryPointScale(PROJECT), { wrapper })

    expect(result.current.scale).toBe('sequential')
    await waitFor(() => expect(mockApiFetch).toHaveBeenCalled())
    expect(result.current.scale).toBe('sequential')
    expect(result.current.globalScale).toBe('sequential')
  })
})
