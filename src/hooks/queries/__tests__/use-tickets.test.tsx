import { readFileSync } from 'node:fs'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { recordTicketEdit } from '@/lib/actions/ticket-edits'
import { apiFetch } from '@/lib/base-path'
import { getDataProvider } from '@/lib/data-provider'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import {
  batchCreateTicketsAPI,
  batchDeleteTicketsAPI,
  createTicketAPI,
  deleteTicketAPI,
  restoreTicketsAPI,
  updateTicketAPI,
  useColumnsByProject,
  useCreateTicket,
  useDeleteTicket,
  useProjectSprints,
  useTicketSearch,
  useTicketSprintHistory,
  useTicketsByProject,
  useUpdateTicket,
} from '../use-tickets'

vi.mock('@/lib/data-provider', () => ({ getDataProvider: vi.fn() }))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: vi.fn(() => 'tab-1') }))
vi.mock('@/lib/toast', () => ({ showToast: { success: vi.fn(), error: vi.fn() } }))

const mockGetDataProvider = vi.mocked(getDataProvider)
const mockApiFetch = vi.mocked(apiFetch)
const P = 'p1'

let provider: Record<string, ReturnType<typeof vi.fn>>

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

function seedBoard(tickets: TicketWithRelations[] = []) {
  const columns: ColumnWithTickets[] = [
    { id: 'col-1', name: 'To Do', order: 0, projectId: P, tickets },
    { id: 'col-2', name: 'Done', order: 1, projectId: P, tickets: [] },
  ]
  useBoardStore.setState({ projects: { [P]: columns }, _hasHydrated: true })
}

beforeEach(() => {
  vi.clearAllMocks()
  provider = {
    getColumnsWithTickets: vi.fn().mockResolvedValue([]),
    getTickets: vi.fn().mockResolvedValue([]),
    createTicket: vi.fn(),
    updateTicket: vi.fn(),
    deleteTicket: vi.fn().mockResolvedValue({ undoToken: null }),
    getSprints: vi.fn().mockResolvedValue([]),
    getLabels: vi.fn().mockResolvedValue([]),
    searchTickets: vi.fn().mockResolvedValue([]),
  }
  mockGetDataProvider.mockReturnValue(provider as never)
  seedBoard()
})

describe('imperative API helpers', () => {
  it('createTicketAPI delegates to the provider', async () => {
    provider.createTicket.mockResolvedValue(createMockTicket({ id: 'srv-1' }))
    const result = await createTicketAPI(P, 'col-1', { title: 'T' })
    expect(result.id).toBe('srv-1')
    expect(provider.createTicket).toHaveBeenCalled()
  })

  it('deleteTicketAPI skips the API for temp ticket ids', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await deleteTicketAPI(P, 'ticket-1766000000000-ab12cd3')
    await deleteTicketAPI(P, 'temp-1766000000000')
    expect(provider.deleteTicket).not.toHaveBeenCalled()
  })

  it('deleteTicketAPI deletes real ticket ids', async () => {
    await deleteTicketAPI(P, 'srv-1')
    expect(provider.deleteTicket).toHaveBeenCalledWith(P, 'srv-1')
  })

  it('updateTicketAPI returns the updates as-is for temp ids without calling the API', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await updateTicketAPI(P, 'ticket-temp-1', { title: 'X' })
    expect(result).toMatchObject({ id: 'ticket-temp-1', title: 'X' })
    expect(provider.updateTicket).not.toHaveBeenCalled()
  })

  it('updateTicketAPI calls the provider for real ids', async () => {
    provider.updateTicket.mockResolvedValue(createMockTicket({ id: 'srv-1', title: 'X' }))
    await updateTicketAPI(P, 'srv-1', { title: 'X' })
    expect(provider.updateTicket).toHaveBeenCalled()
  })

  it('batchCreateTicketsAPI sends every ticket in one request and maps temp ids in order', async () => {
    const notes = [{ ticketId: 'srv-b', key: 'PUNT-2', notes: ['without its assignee (left)'] }]
    provider.createTickets = vi.fn().mockResolvedValue({
      tickets: [createMockTicket({ id: 'srv-a' }), createMockTicket({ id: 'srv-b' })],
      notes,
    })

    const { tickets: map, notes: reported } = await batchCreateTicketsAPI(P, [
      { tempId: 'tmp-a', columnId: 'col-1', ticketData: { title: 'A' } },
      { tempId: 'tmp-b', columnId: 'col-2', ticketData: { title: 'B' } },
    ])

    expect(provider.createTickets).toHaveBeenCalledTimes(1)
    expect(provider.createTicket).not.toHaveBeenCalled()
    const [projectId, inputs, options] = provider.createTickets.mock.calls[0]
    expect(projectId).toBe(P)
    // A copy is made without the people of the original who left the project,
    // and what the server says it left out is passed on
    expect(options).toEqual({ dropFormerMembers: true })
    expect(reported).toEqual(notes)
    expect(inputs.map((i: { title: string; columnId: string }) => [i.title, i.columnId])).toEqual([
      ['A', 'col-1'],
      ['B', 'col-2'],
    ])
    expect([...map.keys()]).toEqual(['tmp-a', 'tmp-b'])
    expect(map.get('tmp-a')?.id).toBe('srv-a')
    expect(map.get('tmp-b')?.id).toBe('srv-b')
  })

  it('batchCreateTicketsAPI sends the full content of a ticket, and no id, number or date', async () => {
    const copied = createMockTicket({
      id: 'real-7',
      number: 7,
      title: 'Copied',
      environment: 'Production',
      affectedVersion: '1.0',
      fixVersion: '1.1',
      creatorId: 'user-9',
      watchers: [{ id: 'user-2' }, { id: 'user-3' }] as never,
    })
    provider.createTickets = vi.fn().mockResolvedValue({ tickets: [copied], notes: [] })

    await batchCreateTicketsAPI(P, [{ tempId: 'tmp-a', columnId: 'col-1', ticketData: copied }])

    const [, inputs] = provider.createTickets.mock.calls[0]
    expect(inputs[0]).toMatchObject({
      title: 'Copied',
      columnId: 'col-1',
      environment: 'Production',
      affectedVersion: '1.0',
      fixVersion: '1.1',
      watcherIds: ['user-2', 'user-3'],
    })
    for (const key of ['id', 'number', 'restore', 'createdAt', 'resolvedAt']) {
      expect(inputs[0]).not.toHaveProperty(key)
    }
  })

  it('batchCreateTicketsAPI fails as a whole when the request fails', async () => {
    provider.createTickets = vi.fn().mockRejectedValue(new Error('boom'))

    await expect(
      batchCreateTicketsAPI(P, [
        { tempId: 'tmp-a', columnId: 'col-1', ticketData: { title: 'A' } },
        { tempId: 'tmp-b', columnId: 'col-1', ticketData: { title: 'B' } },
      ]),
    ).rejects.toThrow('boom')
  })

  it('batchCreateTicketsAPI makes no request for an empty list', async () => {
    provider.createTickets = vi.fn()

    const { tickets: map } = await batchCreateTicketsAPI(P, [])

    expect(map.size).toBe(0)
    expect(provider.createTickets).not.toHaveBeenCalled()
  })

  it('batchDeleteTicketsAPI splits succeeded and failed ids and keeps each undo token', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    provider.deleteTicket
      .mockResolvedValueOnce({ undoToken: 'token-1' })
      .mockRejectedValueOnce(new Error('nope'))
      .mockResolvedValueOnce({ undoToken: null })
    const result = await batchDeleteTicketsAPI(P, ['srv-1', 'srv-2', 'srv-3'])
    expect(result.succeeded).toEqual(['srv-1', 'srv-3'])
    expect(result.failed).toEqual(['srv-2'])
    expect([...result.undoTokens]).toEqual([
      ['srv-1', 'token-1'],
      ['srv-3', null],
    ])
  })

  it('deleteTicketAPI returns the undo token, and asks nothing for a ticket that was never saved', async () => {
    provider.deleteTicket.mockResolvedValue({ undoToken: 'token-1' })

    expect(await deleteTicketAPI(P, 'srv-1')).toBe('token-1')
    expect(await deleteTicketAPI(P, 'ticket-1766000000000-abc')).toBeNull()
    expect(provider.deleteTicket).toHaveBeenCalledTimes(1)
  })

  it('restoreTicketsAPI sends only the tokens and maps the restored tickets by id', async () => {
    const restored = createMockTicket({ id: 'srv-1', number: 4 })
    const notes = [{ ticketId: 'srv-1', key: 'PUNT-4', notes: ['without label "x" (deleted)'] }]
    provider.restoreTickets = vi.fn().mockResolvedValue({ tickets: [restored], notes })

    const result = await restoreTicketsAPI(P, ['token-1'])

    expect(provider.restoreTickets).toHaveBeenCalledWith(P, ['token-1'])
    expect(result.tickets.get('srv-1')).toBe(restored)
    expect(result.notes).toEqual(notes)
  })

  it('restoreTicketsAPI makes no request for an empty list', async () => {
    provider.restoreTickets = vi.fn()

    const result = await restoreTicketsAPI(P, [])

    expect(result.tickets.size).toBe(0)
    expect(result.notes).toEqual([])
    expect(provider.restoreTickets).not.toHaveBeenCalled()
  })
})

describe('query hooks', () => {
  it('useColumnsByProject maps columns and syncs the board', async () => {
    provider.getColumnsWithTickets.mockResolvedValue([
      { id: 'col-1', name: 'To Do', order: 0, projectId: P, tickets: [] },
    ])
    const { result } = renderHook(() => useColumnsByProject(P), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.[0]).toMatchObject({ id: 'col-1', icon: null })
  })

  it('useColumnsByProject respects enabled: false', () => {
    const { result } = renderHook(() => useColumnsByProject(P, { enabled: false }), { wrapper })
    expect(result.current.fetchStatus).toBe('idle')
  })

  it('useTicketsByProject fetches and syncs tickets to the board', async () => {
    provider.getTickets.mockResolvedValue([createMockTicket({ id: 't1', columnId: 'col-1' })])
    const { result } = renderHook(() => useTicketsByProject(P), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    await waitFor(() => {
      const ids = useBoardStore
        .getState()
        .getColumns(P)
        .flatMap((c) => c.tickets.map((t) => t.id))
      expect(ids).toContain('t1')
    })
  })

  it('useProjectSprints fetches via the provider', async () => {
    provider.getSprints.mockResolvedValue([{ id: 's1' }])
    const { result } = renderHook(() => useProjectSprints(P), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toHaveLength(1)
  })

  it('useTicketSearch is disabled for an empty query and runs for a non-empty one', async () => {
    const { result: idle } = renderHook(() => useTicketSearch(P, '  '), { wrapper })
    expect(idle.current.fetchStatus).toBe('idle')

    provider.searchTickets.mockResolvedValue([createMockTicket({ id: 't1' })])
    const { result } = renderHook(() => useTicketSearch(P, 'bug'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(provider.searchTickets).toHaveBeenCalledWith(P, { query: 'bug', limit: 20 })
  })

  it('useTicketSprintHistory fetches history and is disabled without a ticketId', async () => {
    const { result: idle } = renderHook(() => useTicketSprintHistory(P, undefined), { wrapper })
    expect(idle.current.fetchStatus).toBe('idle')

    mockApiFetch.mockResolvedValue(new Response(JSON.stringify([{ id: 'h1' }]), { status: 200 }))
    const { result } = renderHook(() => useTicketSprintHistory(P, 't1'), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toHaveLength(1)
  })

  it('useTicketSprintHistory surfaces a fetch error', async () => {
    mockApiFetch.mockResolvedValue(new Response('x', { status: 500 }))
    const { result } = renderHook(() => useTicketSprintHistory(P, 't1'), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
  })

  it('useTicketSprintHistory returns an empty history without any request in demo mode', async () => {
    vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true')
    try {
      mockApiFetch.mockResolvedValue(new Response('x', { status: 500 }))
      const { result } = renderHook(() => useTicketSprintHistory(P, 't1'), { wrapper })
      await waitFor(() => expect(result.current.isFetching).toBe(false))
      expect(result.current.isError).toBe(false)
      expect(result.current.data).toEqual([])
      expect(mockApiFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('ticket mutations', () => {
  it('useCreateTicket optimistically adds the temp ticket then swaps in the server ticket', async () => {
    const temp = createMockTicket({ id: 'ticket-temp', columnId: 'col-1' })
    provider.createTicket.mockResolvedValue(createMockTicket({ id: 'srv-1', columnId: 'col-1' }))

    const { result } = renderHook(() => useCreateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      columnId: 'col-1',
      data: { title: 'T' },
      tempTicket: temp,
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const ids = useBoardStore
      .getState()
      .getColumns(P)
      .flatMap((c) => c.tickets.map((t) => t.id))
    expect(ids).toContain('srv-1')
    expect(ids).not.toContain('ticket-temp')
  })

  it('useCreateTicket sends the files chosen in the dialog with the ticket: one request', async () => {
    const temp = createMockTicket({ id: 'ticket-temp', columnId: 'col-1' })
    provider.createTicket.mockResolvedValue(createMockTicket({ id: 'srv-1', columnId: 'col-1' }))
    const upload = {
      id: 'upload-1',
      filename: '1700000000000-abc.png',
      originalName: 'diagram.png',
      mimetype: 'image/png',
      size: 68,
      url: '/uploads/1700000000000-abc.png',
      category: 'image' as const,
    }

    const { result } = renderHook(() => useCreateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      columnId: 'col-1',
      data: { title: 'T', attachments: [upload] },
      tempTicket: temp,
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(provider.createTicket).toHaveBeenCalledTimes(1)
    expect(provider.createTicket.mock.calls[0][1]).toMatchObject({
      title: 'T',
      attachments: [
        {
          filename: '1700000000000-abc.png',
          originalName: 'diagram.png',
          url: '/uploads/1700000000000-abc.png',
          mimeType: 'image/png',
        },
      ],
    })
    // Nothing is attached afterwards with a second request
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it('useCreateTicket sends no attachments field for a ticket without files', async () => {
    provider.createTicket.mockResolvedValue(createMockTicket({ id: 'srv-1', columnId: 'col-1' }))

    const { result } = renderHook(() => useCreateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      columnId: 'col-1',
      data: { title: 'T', attachments: [] },
      tempTicket: createMockTicket({ id: 'ticket-temp', columnId: 'col-1' }),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(provider.createTicket.mock.calls[0][1]).not.toHaveProperty('attachments')
  })

  it('the create dialog hands the chosen files to the create mutation', () => {
    // The dialog used to pass every field of the form except the files, so a
    // ticket was created without them and the uploads were left behind
    const dialog = readFileSync('src/components/tickets/create-ticket-dialog.tsx', 'utf8')
    const mutation = dialog.slice(dialog.indexOf('createTicketMutation.mutateAsync({'))
    expect(mutation.slice(0, mutation.indexOf('tempTicket,'))).toContain(
      'attachments: formData.attachments',
    )
  })

  it('useCreateTicket rolls back and toasts on error', async () => {
    const temp = createMockTicket({ id: 'ticket-temp', columnId: 'col-1' })
    provider.createTicket.mockRejectedValue(new Error('failed'))

    const { result } = renderHook(() => useCreateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      columnId: 'col-1',
      data: { title: 'T' },
      tempTicket: temp,
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    const ids = useBoardStore
      .getState()
      .getColumns(P)
      .flatMap((c) => c.tickets.map((t) => t.id))
    expect(ids).not.toContain('ticket-temp')
    expect(showToast.error).toHaveBeenCalledWith('failed')
  })

  it('useUpdateTicket applies the change optimistically and rolls back on error', async () => {
    seedBoard([createMockTicket({ id: 't1', columnId: 'col-1', priority: 'low' })])
    provider.updateTicket.mockRejectedValue(new Error('nope'))

    const { result } = renderHook(() => useUpdateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      ticketId: 't1',
      updates: { priority: 'high' },
      previousTicket: createMockTicket({ id: 't1', columnId: 'col-1', priority: 'low' }),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    const t = useBoardStore
      .getState()
      .getColumns(P)
      .flatMap((c) => c.tickets)
      .find((t) => t.id === 't1')
    expect(t?.priority).toBe('low') // restored
    expect(showToast.error).toHaveBeenCalledWith('nope')
  })

  it('useUpdateTicket takes back its own change only, and drops the undo entry of a failed edit', async () => {
    const ticket = createMockTicket({ id: 't1', columnId: 'col-1', priority: 'low' })
    seedBoard([ticket, createMockTicket({ id: 't2', columnId: 'col-1', priority: 'low' })])
    let refuse: (error: Error) => void = () => {}
    provider.updateTicket.mockReturnValue(
      new Promise<TicketWithRelations>((_resolve, reject) => {
        refuse = reject
      }),
    )
    useUndoStore.setState({ undoStack: [], redoStack: [] })
    const undoEntry = recordTicketEdit(P, ticket, { priority: 'high' })

    const { result } = renderHook(() => useUpdateTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      ticketId: 't1',
      updates: { priority: 'high' },
      previousTicket: ticket,
      undoEntry,
    })
    await waitFor(() => expect(provider.updateTicket).toHaveBeenCalled())
    // Meanwhile: another ticket changes, and so does another field of this one
    useBoardStore.getState().updateTicket(P, 't2', { priority: 'critical' })
    useBoardStore.getState().updateTicket(P, 't1', { storyPoints: 13 })
    refuse(new Error('nope'))

    await waitFor(() => expect(result.current.isError).toBe(true))
    const shown = Object.fromEntries(
      useBoardStore
        .getState()
        .getColumns(P)
        .flatMap((c) => c.tickets)
        .map((t) => [t.id, [t.priority, t.storyPoints]]),
    )
    expect(shown).toEqual({ t1: ['low', 13], t2: ['critical', 5] })
    expect(useUndoStore.getState().undoStack).toEqual([])
  })

  describe('useUpdateTicket sends what the user changed (PUNT-466)', () => {
    const done = () => useBoardStore.getState().getColumns(P)[1].tickets
    const T1 = '2026-01-05T10:00:00.000Z'

    it('a resolution: the board shows it coupled, the request carries the resolution alone', async () => {
      const ticket = createMockTicket({ id: 't1', columnId: 'col-1', resolution: null })
      seedBoard([ticket])
      let answer: (saved: TicketWithRelations) => void = () => {}
      provider.updateTicket.mockReturnValue(
        new Promise<TicketWithRelations>((resolve) => {
          answer = resolve
        }),
      )

      const { result } = renderHook(() => useUpdateTicket(), { wrapper })
      result.current.mutate({
        projectId: P,
        ticketId: 't1',
        updates: { resolution: 'Done' },
        previousTicket: ticket,
      })

      // At once: in Done, resolved, as the server will couple it
      await waitFor(() => expect(done().map((t) => t.id)).toEqual(['t1']))
      expect(done()[0].resolution).toBe('Done')
      expect(done()[0].resolvedAt).toBeInstanceOf(Date)
      // The column and the date are the server's to decide
      expect(provider.updateTicket).toHaveBeenCalledWith(P, 't1', { resolution: 'Done' })

      // The answer: the date the server stored replaces this browser's
      answer({ ...ticket, columnId: 'col-2', resolution: 'Done', resolvedAt: T1 as never })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(done()[0].resolvedAt).toEqual(new Date(T1))
    })

    it('takes over the column the server holds the ticket in', async () => {
      // This tab shows t1 in To Do; somebody else moved it to Done
      const ticket = createMockTicket({ id: 't1', columnId: 'col-1', priority: 'low' })
      seedBoard([ticket])
      provider.updateTicket.mockResolvedValue({
        ...ticket,
        priority: 'high',
        columnId: 'col-2',
        order: 0,
        resolution: 'Done',
        resolvedAt: T1,
      })

      const { result } = renderHook(() => useUpdateTicket(), { wrapper })
      result.current.mutate({
        projectId: P,
        ticketId: 't1',
        updates: { priority: 'high' },
        previousTicket: ticket,
      })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))
      expect(provider.updateTicket).toHaveBeenCalledWith(P, 't1', { priority: 'high' })
      expect(done()).toHaveLength(1)
      expect(done()[0]).toMatchObject({ id: 't1', priority: 'high', resolution: 'Done' })
    })
  })

  it('useDeleteTicket optimistically removes then restores on error', async () => {
    const ticket = createMockTicket({ id: 't1', columnId: 'col-1' })
    seedBoard([ticket])
    provider.deleteTicket.mockRejectedValue(new Error('cannot'))

    const { result } = renderHook(() => useDeleteTicket(), { wrapper })
    result.current.mutate({
      projectId: P,
      ticketId: 't1',
      columnId: 'col-1',
      deletedTicket: ticket,
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    const ids = useBoardStore
      .getState()
      .getColumns(P)
      .flatMap((c) => c.tickets.map((t) => t.id))
    expect(ids).toContain('t1') // restored
    expect(showToast.error).toHaveBeenCalledWith('cannot')
  })
})
