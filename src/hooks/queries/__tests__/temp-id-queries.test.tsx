/**
 * Queries must not ask the server about optimistic placeholder ids.
 *
 * A project being created sits in the sidebar as `temp-<timestamp>`, and a
 * pasted ticket opens in the drawer as `ticket-<timestamp>-<random>`, until the
 * server answers with the real row. The server has never heard of those ids,
 * so every request for them was a guaranteed 404 (or, before PUNT-449, a 500).
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useProjectMembers } from '@/hooks/use-current-user'
import { useMyPermissions, useMyRealPermissions } from '@/hooks/use-permissions'
import { apiFetch } from '@/lib/base-path'
import { useTicketActivity } from '../use-activity'
import { useTicketAttachments } from '../use-attachments'
import { useTicketComments } from '../use-comments'
import { useTicketLinks } from '../use-ticket-links'
import { useTicketSprintHistory } from '../use-tickets'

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
    data: { user: { id: 'u1', username: 'someone', name: 'Someone', email: null } },
  }),
}))

const mockApiFetch = vi.mocked(apiFetch)

const TEMP_PROJECT = 'temp-1766900000000'
const TEMP_TICKET = 'ticket-1766900000000-k3j9x2a'
const PROJECT = 'cmlek4yk1001ccndkyyvnsed8'
const TICKET = 'cmlek4yk1001dcndk0abcdefg'

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

/** Let any query that is going to fire, fire. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApiFetch.mockImplementation(async () => new Response(JSON.stringify([]), { status: 200 }))
})

type TicketHook = (projectId: string, ticketId: string) => { fetchStatus: string }

const TICKET_HOOKS: Array<[string, TicketHook]> = [
  ['useTicketComments', (p, t) => useTicketComments(p, t)],
  ['useTicketSprintHistory', (p, t) => useTicketSprintHistory(p, t)],
  ['useTicketActivity', (p, t) => useTicketActivity(p, t)],
  ['useTicketAttachments', (p, t) => useTicketAttachments(p, t)],
  ['useTicketLinks', (p, t) => useTicketLinks(p, t)],
]

describe('ticket queries', () => {
  it.each(TICKET_HOOKS)(
    '%s makes no request for a pasted ticket that is not saved yet',
    async (_n, hook) => {
      const { result } = renderHook(() => hook(PROJECT, TEMP_TICKET), { wrapper })
      await settle()

      expect(mockApiFetch).not.toHaveBeenCalled()
      expect(result.current.fetchStatus).toBe('idle')
    },
  )

  it.each(TICKET_HOOKS)('%s still fetches for a saved ticket', async (_n, hook) => {
    renderHook(() => hook(PROJECT, TICKET), { wrapper })

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1))
    expect(String(mockApiFetch.mock.calls[0][0])).toContain(`/tickets/${TICKET}/`)
  })

  it('starts fetching once the temp id is replaced by the saved one', async () => {
    const { rerender } = renderHook(({ id }) => useTicketComments(PROJECT, id), {
      wrapper,
      initialProps: { id: TEMP_TICKET },
    })
    await settle()
    expect(mockApiFetch).not.toHaveBeenCalled()

    rerender({ id: TICKET })

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1))
    expect(String(mockApiFetch.mock.calls[0][0])).toBe(
      `/api/projects/${PROJECT}/tickets/${TICKET}/comments`,
    )
  })
})

type ProjectHook = (projectId: string) => unknown

const PROJECT_HOOKS: Array<[string, ProjectHook]> = [
  ['useMyPermissions', (p) => useMyPermissions(p)],
  ['useMyRealPermissions', (p) => useMyRealPermissions(p)],
  ['useProjectMembers', (p) => useProjectMembers(p)],
]

describe('project queries', () => {
  it.each(PROJECT_HOOKS)(
    '%s makes no request for a project that is still being created',
    async (_n, hook) => {
      renderHook(() => hook(TEMP_PROJECT), { wrapper })
      await settle()

      expect(mockApiFetch).not.toHaveBeenCalled()
    },
  )

  it.each(PROJECT_HOOKS)('%s still fetches for a saved project', async (_n, hook) => {
    renderHook(() => hook(PROJECT), { wrapper })

    await waitFor(() => expect(mockApiFetch).toHaveBeenCalledTimes(1))
    expect(String(mockApiFetch.mock.calls[0][0])).toContain(`/api/projects/${PROJECT}/`)
  })

  it('reports permissions as not loaded yet (undefined) for a temp project', async () => {
    const { result } = renderHook(() => useMyPermissions(TEMP_PROJECT), { wrapper })
    await settle()

    expect(result.current.data).toBeUndefined()
    expect(result.current.isError).toBe(false)
  })
})
