/**
 * `?ticket=KEY` opens the ticket, also when the board this browser has in
 * localStorage is older than the ticket.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ticketKeys, useTicketsByProject } from '@/hooks/queries/use-tickets'
import { useBoardStore } from '@/stores/board-store'
import { useProjectsStore } from '@/stores/projects-store'
import { useUIStore } from '@/stores/ui-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

const router = vi.hoisted(() => ({ replace: vi.fn(), search: '' }))
const getTickets = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  usePathname: () => '/projects/PUNT/backlog',
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(router.search),
}))
vi.mock('@/lib/data-provider', () => ({ getDataProvider: () => ({ getTickets }) }))

import { useTicketUrlSync } from '../use-ticket-url-sync'

const PROJECT_ID = 'project-1'
const ticket = (number: number) =>
  ({ id: `ticket-${number}`, number, columnId: 'todo', order: number }) as TicketWithRelations
const board = (tickets: TicketWithRelations[]) =>
  [{ id: 'todo', name: 'To Do', order: 0, tickets }] as unknown as ColumnWithTickets[]

/** A request for the tickets that the test answers. */
function pendingFetch() {
  const answer = Promise.withResolvers<TicketWithRelations[]>()
  getTickets.mockReturnValueOnce(answer.promise)
  return answer
}

let queryClient: QueryClient

function open(search: string) {
  router.search = search
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return renderHook(
    () => {
      const tickets = useTicketsByProject(PROJECT_ID)
      return useTicketUrlSync('PUNT', tickets)
    },
    { wrapper },
  )
}

const activeTicket = () => useUIStore.getState().activeTicketId

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  getTickets.mockReset()
  router.replace.mockReset()
  useUIStore.setState({ activeTicketId: null })
  useProjectsStore.setState({
    projects: [{ id: PROJECT_ID, key: 'PUNT', name: 'PUNT' }],
  } as never)
  // What the browser remembers from its last visit
  useBoardStore.setState({
    projects: { [PROJECT_ID]: board([ticket(1)]) },
    _hasHydrated: true,
  })
})

afterEach(() => queryClient.clear())

describe('useTicketUrlSync', () => {
  it('opens a ticket the cached board has without waiting for the server', () => {
    pendingFetch()
    open('ticket=PUNT-1')
    expect(activeTicket()).toBe('ticket-1')
  })

  it('opens a ticket that is newer than the cached board once the tickets arrive', async () => {
    const fetch = pendingFetch()
    open('ticket=punt-2')

    expect(activeTicket()).toBeNull()
    expect(router.replace).not.toHaveBeenCalled()

    await act(async () => fetch.resolve([ticket(1), ticket(2)]))

    await waitFor(() => expect(activeTicket()).toBe('ticket-2'))
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('opens it in a browser that has no board of the project at all', async () => {
    useBoardStore.setState({ projects: {} })
    const fetch = pendingFetch()
    open('ticket=PUNT-2')
    await act(async () => fetch.resolve([ticket(2)]))
    await waitFor(() => expect(activeTicket()).toBe('ticket-2'))
  })

  it('asks the server when the tickets were fetched a moment ago, before the ticket', async () => {
    queryClient.setQueryData(ticketKeys.byProject(PROJECT_ID), [ticket(1)])
    const fetch = pendingFetch()
    open('ticket=PUNT-2')

    await waitFor(() => expect(getTickets).toHaveBeenCalledTimes(1))
    await act(async () => fetch.resolve([ticket(1), ticket(2)]))

    await waitFor(() => expect(activeTicket()).toBe('ticket-2'))
  })

  it('opens nothing for a key that does not exist, and takes it out of the address', async () => {
    const fetch = pendingFetch()
    const { rerender } = open('ticket=PUNT-999&view=x')
    await act(async () => fetch.resolve([ticket(1), ticket(2)]))

    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith('/projects/PUNT/backlog?view=x', {
        scroll: false,
      }),
    )
    router.search = 'view=x'
    rerender()
    expect(activeTicket()).toBeNull()
    expect(getTickets).toHaveBeenCalledTimes(1)
  })

  it.each(['ticket=OTHER-2', 'ticket=nonsense'])(
    'does not wait for a key that cannot be in this project (%s)',
    async (search) => {
      pendingFetch()
      open(search)
      await waitFor(() => expect(router.replace).toHaveBeenCalled())
      expect(activeTicket()).toBeNull()
    },
  )

  it('keeps the address when the tickets cannot be fetched, and opens the ticket later', async () => {
    const fetch = pendingFetch()
    open('ticket=PUNT-2')
    await act(async () => fetch.reject(new Error('offline')))
    expect(router.replace).not.toHaveBeenCalled()
    expect(getTickets).toHaveBeenCalledTimes(1)

    getTickets.mockResolvedValueOnce([ticket(1), ticket(2)])
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ticketKeys.byProject(PROJECT_ID) })
    })
    await waitFor(() => expect(activeTicket()).toBe('ticket-2'))
  })

  it('does not replace a ticket the user opens while it is waiting', async () => {
    const fetch = pendingFetch()
    open('ticket=PUNT-2')

    act(() => useUIStore.getState().setActiveTicketId('ticket-1'))
    await act(async () => fetch.resolve([ticket(1), ticket(2)]))

    expect(activeTicket()).toBe('ticket-1')
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith('/projects/PUNT/backlog?ticket=PUNT-1', {
        scroll: false,
      }),
    )
  })
})
