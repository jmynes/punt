import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeEventSource } from '@/__tests__/utils/fake-event-source'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { activityKeys } from '@/hooks/queries/use-activity'
import { commentKeys } from '@/hooks/queries/use-comments'
import { roleKeys } from '@/hooks/queries/use-roles'
import { sprintKeys } from '@/hooks/queries/use-sprints'
import {
  columnKeys,
  labelKeys,
  ticketKeys,
  useColumnsByProject,
  useTicketsByProject,
} from '@/hooks/queries/use-tickets'
import { getDataProvider } from '@/lib/data-provider'
import { useBoardStore } from '@/stores/board-store'
import type { ColumnWithTickets } from '@/types'
import { getTabId, useRealtime } from '../use-realtime'

vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/lib/toast', () => ({ showToast: { success: vi.fn(), error: vi.fn() } }))

const P = 'p1'
const OTHER_TAB = 'some-other-tab'

function makeClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

// One client per test (created in beforeEach); the wrapper is a module-level
// component so React keeps a stable identity for it.
let queryClient: QueryClient

function Wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

/** Mount useRealtime for project P and return what the handler invalidated. */
function connect() {
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  renderHook(() => useRealtime(P), { wrapper: Wrapper })
  const source = FakeEventSource.latest()
  act(() => source.emit({ type: 'connected', userId: 'u1' }))
  return {
    source,
    invalidated: () => invalidate.mock.calls.map(([filters]) => filters?.queryKey),
  }
}

const sprintEvent = (type: string, tabId: string | undefined = OTHER_TAB) => ({
  type,
  projectId: P,
  sprintId: 's1',
  userId: 'u2',
  tabId,
  timestamp: 1,
})

const columnEvent = (type: string, tabId: string | undefined = OTHER_TAB) => ({
  type,
  projectId: P,
  columnId: 'col-9',
  userId: 'u2',
  tabId,
  timestamp: 1,
})

beforeEach(() => {
  FakeEventSource.reset()
  vi.stubGlobal('EventSource', FakeEventSource)
  queryClient = makeClient()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useRealtime', () => {
  it('subscribes to the project event stream', () => {
    const { source } = connect()
    expect(source.url).toBe(`/api/projects/${P}/events`)
  })

  describe('sprint events', () => {
    // Completing a sprint moves its open tickets to the backlog or the next
    // sprint; deleting one sends them to the backlog. Tickets also embed their
    // sprint's name and status, so start / reopen / edit change ticket data too.
    it.each([
      'sprint.completed',
      'sprint.deleted',
      'sprint.started',
      'sprint.reopened',
      'sprint.updated',
    ])('%s from another tab refetches tickets as well as sprints', (type) => {
      const { source, invalidated } = connect()

      act(() => source.emit(sprintEvent(type)))

      expect(invalidated()).toContainEqual(sprintKeys.byProject(P))
      expect(invalidated()).toContainEqual(sprintKeys.active(P))
      expect(invalidated()).toContainEqual(ticketKeys.byProject(P))
    })

    it('sprint.created only refetches sprints (a new sprint holds no tickets)', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(sprintEvent('sprint.created')))

      expect(invalidated()).toContainEqual(sprintKeys.byProject(P))
      expect(invalidated()).not.toContainEqual(ticketKeys.byProject(P))
    })

    it('ignores a sprint event that this tab caused (X-Tab-Id echo)', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(sprintEvent('sprint.completed', getTabId())))

      expect(invalidated()).toEqual([])
    })
  })

  describe('column events', () => {
    it.each(['column.created', 'column.updated', 'column.reordered'])(
      '%s from another tab refetches the columns',
      (type) => {
        const { source, invalidated } = connect()

        act(() => source.emit(columnEvent(type)))

        expect(invalidated()).toContainEqual(columnKeys.byProject(P))
        expect(invalidated()).not.toContainEqual(ticketKeys.byProject(P))
      },
    )

    it('column.deleted also refetches tickets (they were moved to another column)', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(columnEvent('column.deleted')))

      expect(invalidated()).toContainEqual(columnKeys.byProject(P))
      expect(invalidated()).toContainEqual(ticketKeys.byProject(P))
    })

    it('ignores a column event that this tab caused (X-Tab-Id echo)', () => {
      const { source, invalidated } = connect()

      act(() => source.emit(columnEvent('column.created', getTabId())))

      expect(invalidated()).toEqual([])
    })
  })

  describe('label events', () => {
    // Every ticket embeds the name and colour of its labels
    it.each(['label.updated', 'label.deleted'])(
      '%s from another tab refetches tickets as well as labels',
      (type) => {
        const { source, invalidated } = connect()

        act(() => source.emit({ type, projectId: P, labelId: 'l1', tabId: OTHER_TAB }))

        expect(invalidated()).toEqual([labelKeys.byProject(P), ticketKeys.byProject(P)])
      },
    )

    it('ignores a label event that this tab caused (X-Tab-Id echo)', () => {
      const { source, invalidated } = connect()

      act(() => source.emit({ type: 'label.updated', projectId: P, tabId: getTabId() }))

      expect(invalidated()).toEqual([])
    })
  })

  describe('events that already propagated', () => {
    it('ticket events refetch tickets and the ticket activity', () => {
      const { source, invalidated } = connect()

      act(() =>
        source.emit({ type: 'ticket.moved', projectId: P, ticketId: 't1', tabId: OTHER_TAB }),
      )

      expect(invalidated()).toEqual([
        ticketKeys.byProject(P),
        commentKeys.all, // narrowed to the ticket: see the next test
        activityKeys.forTicket(P, 't1'),
      ])
    })

    // Adding, editing and deleting a comment are all announced as
    // ticket.updated. An agent's request names no tab.
    it.each([OTHER_TAB, undefined])(
      "another user's comment (tab %s) refetches the comments of that ticket only",
      async (tabId) => {
        const fetched: string[] = []
        const { source } = connect()
        for (const ticketId of ['t1', 't2']) {
          // The drawer names the project by its key, the event by its id
          const queryKey = commentKeys.forTicket('PUNT', ticketId)
          const queryFn = async () => {
            fetched.push(ticketId)
            return []
          }
          renderHook(() => useQuery({ queryKey, queryFn }), { wrapper: Wrapper })
        }
        await waitFor(() => expect(fetched).toEqual(['t1', 't2']))

        act(() => source.emit({ type: 'ticket.updated', projectId: P, ticketId: 't1', tabId }))

        await waitFor(() => expect(fetched).toEqual(['t1', 't2', 't1']))
      },
    )

    it('a deleted ticket has no comments to fetch', () => {
      const { source, invalidated } = connect()

      act(() =>
        source.emit({ type: 'ticket.deleted', projectId: P, ticketId: 't1', tabId: OTHER_TAB }),
      )

      expect(invalidated()).not.toContainEqual(commentKeys.all)
    })

    it('a ticket event from this tab only refreshes the activity timeline', () => {
      const { source, invalidated } = connect()

      act(() =>
        source.emit({ type: 'ticket.updated', projectId: P, ticketId: 't1', tabId: getTabId() }),
      )

      expect(invalidated()).toEqual([activityKeys.forTicket(P, 't1')])
    })

    it('label and role events refetch labels and roles', () => {
      const { source, invalidated } = connect()

      act(() => source.emit({ type: 'label.created', projectId: P, labelId: 'l1' }))
      act(() => source.emit({ type: 'role.updated', projectId: P, roleId: 'r1' }))

      expect(invalidated()).toEqual([labelKeys.byProject(P), roleKeys.byProject(P)])
    })

    it('ignores keepalive comments and malformed payloads', () => {
      const { source, invalidated } = connect()

      act(() => source.onmessage?.({ data: ': keepalive' }))

      expect(invalidated()).toEqual([])
    })
  })

  describe('board store (end to end through the query hooks)', () => {
    const baseColumns: ColumnWithTickets[] = [
      { id: 'col-1', name: 'To Do', icon: null, color: null, order: 0, projectId: P, tickets: [] },
      { id: 'col-2', name: 'Done', icon: null, color: null, order: 1, projectId: P, tickets: [] },
    ]
    let provider: {
      getColumnsWithTickets: ReturnType<typeof vi.fn>
      getTickets: ReturnType<typeof vi.fn>
    }

    function mountBoard() {
      renderHook(
        () => {
          const columns = useColumnsByProject(P)
          useTicketsByProject(P, { enabled: columns.isSuccess })
          useRealtime(P)
        },
        { wrapper: Wrapper },
      )
    }

    const boardTickets = () =>
      useBoardStore
        .getState()
        .getColumns(P)
        .flatMap((c) => c.tickets)

    beforeEach(() => {
      useBoardStore.setState({ projects: {}, _hasHydrated: true })
      provider = {
        getColumnsWithTickets: vi.fn().mockResolvedValue(baseColumns),
        getTickets: vi.fn().mockResolvedValue([]),
      }
      vi.mocked(getDataProvider).mockReturnValue(provider as never)
    })

    it('moves tickets out of a sprint that another tab completed', async () => {
      const inSprint = createMockTicket({
        id: 't1',
        projectId: P,
        columnId: 'col-1',
        sprintId: 's1',
      })
      provider.getTickets.mockResolvedValue([inSprint])
      mountBoard()
      await waitFor(() => expect(boardTickets().map((t) => t.sprintId)).toEqual(['s1']))

      // Server side the sprint is now completed and the open ticket is in the backlog
      provider.getTickets.mockResolvedValue([{ ...inSprint, sprintId: null, sprint: null }])
      act(() => FakeEventSource.latest().emit(sprintEvent('sprint.completed')))

      await waitFor(() => expect(boardTickets().map((t) => t.sprintId)).toEqual([null]))
    })

    it('adds a column that another tab created', async () => {
      mountBoard()
      await waitFor(() =>
        expect(
          useBoardStore
            .getState()
            .getColumns(P)
            .map((c) => c.name),
        ).toEqual(['To Do', 'Done']),
      )

      provider.getColumnsWithTickets.mockResolvedValue([
        ...baseColumns,
        { id: 'col-9', name: 'QA', icon: null, color: null, order: 2, projectId: P, tickets: [] },
      ])
      act(() => FakeEventSource.latest().emit(columnEvent('column.created')))

      await waitFor(() =>
        expect(
          useBoardStore
            .getState()
            .getColumns(P)
            .map((c) => c.name),
        ).toEqual(['To Do', 'Done', 'QA']),
      )
    })

    it('drops a deleted column and shows its tickets in the column they moved to', async () => {
      const ticket = createMockTicket({ id: 't1', projectId: P, columnId: 'col-2' })
      provider.getTickets.mockResolvedValue([ticket])
      mountBoard()
      await waitFor(() => expect(boardTickets()).toHaveLength(1))

      provider.getColumnsWithTickets.mockResolvedValue([baseColumns[0]])
      provider.getTickets.mockResolvedValue([{ ...ticket, columnId: 'col-1' }])
      act(() => FakeEventSource.latest().emit(columnEvent('column.deleted')))

      await waitFor(() => {
        const columns = useBoardStore.getState().getColumns(P)
        expect(columns.map((c) => c.name)).toEqual(['To Do'])
        expect(columns[0].tickets.map((t) => t.id)).toEqual(['t1'])
      })
    })
  })
})
