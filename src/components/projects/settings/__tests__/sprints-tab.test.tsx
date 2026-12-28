/**
 * The project Sprints settings tab is used by project admins, who are usually
 * not system admins. Its "Reset to System Defaults" used to read the defaults
 * from the admin-only GET /api/admin/settings: a 403 for them, after which the
 * button reset to hardcoded values instead of the system's.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '@/lib/base-path'
import { SprintsTab } from '../sprints-tab'

vi.mock('@/lib/base-path', () => ({
  apiFetch: vi.fn(),
  withBasePath: (path: string) => path,
}))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    status: 'authenticated',
    data: { user: { id: 'u1', username: 'lead', name: 'Project Lead', email: null } },
  }),
}))

const mockApiFetch = vi.mocked(apiFetch)
const PROJECT = 'cmlek4yk1001ccndkyyvnsed8'
/** What the server has stored as the project's own scale (null: use the global default) */
let projectScale: string | null = 'sequential'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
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

beforeEach(() => {
  vi.clearAllMocks()
  projectScale = 'sequential'
  // The server as a project admin who is not a system admin sees it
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
        storyPointScale: projectScale,
        systemDefaults: {
          defaultSprintDuration: 21,
          autoCarryOverIncomplete: false,
          defaultStartTime: '08:30',
          defaultEndTime: '16:30',
          storyPointScale: 'fibonacci',
        },
      })
    }
    if (url === `/api/projects/${PROJECT}/my-permissions`) {
      return json({
        permissions: ['sprints.manage'],
        role: { id: 'r1', name: 'Admin', color: '#000000', position: 1 },
        overrides: [],
        isSystemAdmin: false,
      })
    }
    return json({ error: 'Not found' }, 404)
  })
})

describe('SprintsTab for a project admin who is not a system admin', () => {
  it('resets to the system defaults without calling the admin API', async () => {
    const user = userEvent.setup()
    render(<SprintsTab projectId={PROJECT} projectKey="PROJ" />, { wrapper })

    const reset = await screen.findByRole('button', { name: /Reset to System Defaults/ })
    const duration = screen.getByLabelText(/Default Sprint Duration/) as HTMLInputElement
    expect(duration.value).toBe('14')
    await waitFor(() => expect(reset).toBeEnabled())

    await user.click(reset)

    expect(duration.value).toBe('21')
    expect(screen.getByRole('radio', { name: /Fibonacci/ })).toBeChecked()
    expect(reset).toBeDisabled() // the form now equals the system defaults
    expect(requestedUrls().filter((url) => url.startsWith('/api/admin/'))).toEqual([])
  })
})

describe('SprintsTab for a project without its own story point scale', () => {
  beforeEach(() => {
    projectScale = null
  })

  it('shows the global default scale, not "sequential"', async () => {
    render(<SprintsTab projectId={PROJECT} projectKey="PROJ" />, { wrapper })

    const fibonacci = await screen.findByRole('radio', { name: /Fibonacci/ })
    await waitFor(() => expect(fibonacci).toBeChecked())
    expect(screen.getByRole('radio', { name: /Sequential/ })).not.toBeChecked()
  })

  it('does not turn the inherited scale into an override when another setting is saved', async () => {
    const user = userEvent.setup()
    render(<SprintsTab projectId={PROJECT} projectKey="PROJ" />, { wrapper })

    const duration = (await screen.findByLabelText(/Default Sprint Duration/)) as HTMLInputElement
    await waitFor(() => expect(screen.getByRole('radio', { name: /Fibonacci/ })).toBeChecked())
    fireEvent.change(duration, { target: { value: '10' } })
    await user.click(screen.getByRole('button', { name: /Save/ }))

    await waitFor(() =>
      expect(mockApiFetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true),
    )
    const [, init] = mockApiFetch.mock.calls.find(([, init]) => init?.method === 'PATCH') ?? []
    const sent = JSON.parse(String(init?.body))
    expect(sent.defaultSprintDuration).toBe(10)
    expect(sent).not.toHaveProperty('storyPointScale')
  })

  it('saves a scale the user picked as the project override', async () => {
    const user = userEvent.setup()
    render(<SprintsTab projectId={PROJECT} projectKey="PROJ" />, { wrapper })

    await waitFor(() => expect(screen.getByRole('radio', { name: /Fibonacci/ })).toBeChecked())
    await user.click(screen.getByRole('radio', { name: /Sequential/ }))
    await user.click(screen.getByRole('button', { name: /Save/ }))

    await waitFor(() =>
      expect(mockApiFetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true),
    )
    const [, init] = mockApiFetch.mock.calls.find(([, init]) => init?.method === 'PATCH') ?? []
    expect(JSON.parse(String(init?.body)).storyPointScale).toBe('sequential')
  })
})
