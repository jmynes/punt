/**
 * An action the server refuses is taken back, and nothing else is (PUNT-468 #2).
 *
 * Every action changes the board at once and then asks the server. Between
 * the two, other changes arrive: another session moves a ticket (the event
 * stream delivers it), or the user does the next thing. Taking the failed
 * action back by putting the whole board back as it was before it would wipe
 * those. So a failure takes back the fields, or the placement, of the failed
 * action only, on the board as it is by then.
 *
 * Every case runs the real actions against the real route handlers and the
 * test database (only the session and `apiFetch` are replaced), lets another
 * session change something while the request is on its way, refuses the
 * request, and then compares the board store with the database.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'failp-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('failp-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-failed' }))

import { useUpdateTicket } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'
import { moveTickets, rankTickets, reorderTickets, updateTickets } from '../ticket-actions'
import { effectiveTicketChanges, recordTicketEdit } from '../ticket-edits'
import { parityHarness } from './parity-harness'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const h = parityHarness({ prefix: 'failp', projectKey: 'FAILP' })
const { PROJECT_ID, COLUMNS, otherTab, ticketId } = h
const TAB = 'tab-failed'

const edit = (changes: Record<string, Partial<TicketWithRelations>>) =>
  updateTickets({
    projectId: PROJECT_ID,
    updates: Object.entries(changes).map(([name, fields]) => ({
      ticketId: ticketId(name),
      changes: fields,
    })),
    tabId: TAB,
  })

/** The ticket drawer: `saveTicketEdit` in ticket-detail-drawer.tsx, through its mutation. */
async function drawerSave(name: string, updates: Partial<TicketWithRelations>) {
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: new QueryClient() }, children)
  const { result } = renderHook(() => useUpdateTicket(), { wrapper })

  const oldTicket = { ...h.storeTicket(name) }
  const changes = effectiveTicketChanges(
    oldTicket,
    updates,
    useBoardStore.getState().getColumns(PROJECT_ID),
  )
  const undoEntry = recordTicketEdit(PROJECT_ID, oldTicket, changes)
  await act(async () => {
    await result.current
      .mutateAsync({
        projectId: PROJECT_ID,
        ticketId: oldTicket.id,
        updates,
        previousTicket: oldTicket,
        undoEntry,
      })
      .catch(() => {})
  })
}

const undoTypes = () => useUndoStore.getState().undoStack.map((entry) => entry.action.type)

beforeEach(async () => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await h.setup()
  vi.mocked(apiFetch).mockImplementation((url, init) => h.callRoute(String(url), init))
  await h.seed({ todo: ['a', 'b', 'c', 'd'], doing: ['e'], done: [] })
  await h.loadBoard()
})

afterEach(async () => {
  await h.cleanup()
})

describe('a field edit the server refuses', () => {
  it('is taken back alone: a move that arrived from another session meanwhile stays', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.patch('b', { columnId: COLUMNS.doing }))
    h.refuseRequests(() => true)

    await edit({ a: { priority: 'high' } })

    expect(h.storeTicket('a').priority).toBe('medium')
    expect(h.storeColumn('b')).toBe('doing')
    expect(await h.expectInSync()).toEqual({ todo: ['a', 'c', 'd'], doing: ['e', 'b'], done: [] })
    expect(showToast.error).toHaveBeenCalledTimes(1)
    // Nothing happened, so there is nothing to undo
    expect(undoTypes()).toEqual([])
  })

  it('leaves a field alone that somebody else changed on the same ticket meanwhile', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.patch('a', { storyPoints: 8 }))
    h.refuseRequests(() => true)

    await edit({ a: { priority: 'high' } })

    expect(h.storeTicket('a')).toMatchObject({ priority: 'medium', storyPoints: 8 })
    await h.expectInSync()
  })

  it('a refused resolution returns the ticket to its place, next to its neighbours', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.create('new', 'todo'))
    h.refuseRequests(() => true)

    // Resolving b moves it to Done on the board at once
    await edit({ b: { resolution: 'Done' } })

    expect(h.storeTicket('b').resolution).toBeNull()
    expect(await h.expectInSync()).toEqual({
      todo: ['a', 'b', 'c', 'd', 'new'],
      doing: ['e'],
      done: [],
    })
    expect(undoTypes()).toEqual([])
  })

  it('of several tickets: the saved ones stay saved, and only they can be undone', async () => {
    h.refuseRequests((request) => request.path === '/tickets/b')

    await edit({ a: { priority: 'high' }, b: { priority: 'high' }, c: { priority: 'high' } })

    // a was saved before b was refused; c was never sent
    expect(h.storeTicket('a').priority).toBe('high')
    expect(h.storeTicket('b').priority).toBe('medium')
    expect(h.storeTicket('c').priority).toBe('medium')
    await h.expectInSync()
    const [entry] = useUndoStore.getState().undoStack
    expect(entry.action.type === 'update' && entry.action.tickets.map((t) => t.ticketId)).toEqual([
      ticketId('a'),
    ])
  })

  it('saved from the drawer: the same, and its undo entry is gone', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.patch('c', { columnId: COLUMNS.done }))
    h.refuseRequests(() => true)

    await drawerSave('a', { resolution: 'Done' })

    expect(h.storeTicket('a').resolution).toBeNull()
    expect(await h.expectInSync()).toEqual({ todo: ['a', 'b', 'd'], doing: ['e'], done: ['c'] })
    expect(undoTypes()).toEqual([])
  })
})

describe('a move the server refuses', () => {
  it('is taken back alone: an edit and a move from another session stay', async () => {
    h.whileNextRequestIsInFlight(async () => {
      await otherTab.patch('c', { priority: 'critical' })
      await otherTab.patch('d', { columnId: COLUMNS.done })
    })
    h.refuseRequests(() => true)

    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: [ticketId('a')],
      toColumnId: COLUMNS.doing,
      toIndex: 0,
      tabId: TAB,
    })

    expect(h.storeTicket('c').priority).toBe('critical')
    expect(await h.expectInSync()).toEqual({ todo: ['a', 'b', 'c'], doing: ['e'], done: ['d'] })
    expect(showToast.error).toHaveBeenCalledTimes(1)
    expect(undoTypes()).toEqual([])
  })

  it('to Done: the resolution it showed goes with it', async () => {
    h.refuseRequests(() => true)

    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: h.ids('b', 'c'),
      toColumnId: COLUMNS.done,
      tabId: TAB,
    })

    expect(h.storeTicket('b').resolution).toBeNull()
    expect(await h.expectInSync()).toEqual({ todo: ['a', 'b', 'c', 'd'], doing: ['e'], done: [] })
  })

  it('a ticket the user moved on meanwhile is left where the user put it', async () => {
    // While the first move is on its way the user drags the same card again
    h.whileNextRequestIsInFlight(async () => {
      h.refuseRequests(null)
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: [ticketId('a')],
        toColumnId: COLUMNS.done,
        tabId: TAB,
      })
      h.refuseRequests((request) => request.body.columnId === COLUMNS.doing)
    })
    h.refuseRequests((request) => request.body.columnId === COLUMNS.doing)

    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: [ticketId('a')],
      toColumnId: COLUMNS.doing,
      tabId: TAB,
    })

    // The card is where the second move put it, on the board and on the server
    expect(h.storeColumn('a')).toBe('done')
    expect(h.columnNameOf((await h.serverTicket('a')).columnId)).toBe('done')
    // The second move happened and can be undone; the first left nothing
    expect(undoTypes()).toEqual(['move'])
    // (The board ranked the card through two moves and the server through
    // one: the numbers agree again with the next fetch, the order already does)
    await h.refetch()
    expect(await h.expectInSync()).toEqual({ todo: ['b', 'c', 'd'], doing: ['e'], done: ['a'] })
  })
})

describe('a reorder the server refuses', () => {
  it('within a column: the card goes back, a ticket created meanwhile stays', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.create('new', 'todo'))
    h.refuseRequests(() => true)

    await reorderTickets({
      projectId: PROJECT_ID,
      columnId: COLUMNS.todo,
      ticketIds: [ticketId('d')],
      targetIndex: 0,
      tabId: TAB,
    })

    expect(await h.expectInSync()).toEqual({
      todo: ['a', 'b', 'c', 'd', 'new'],
      doing: ['e'],
      done: [],
    })
    expect(undoTypes()).toEqual([])
  })

  it('in the table: the row goes back, a move from another session stays', async () => {
    h.whileNextRequestIsInFlight(() => otherTab.patch('b', { columnId: COLUMNS.done }))
    h.refuseRequests(() => true)

    const saved = await rankTickets({
      projectId: PROJECT_ID,
      ticketIds: [ticketId('d')],
      beforeTicketId: ticketId('a'),
      tabId: TAB,
      options: { undo: true, rankOnly: true },
    })

    expect(saved).toBe(false)
    expect(await h.expectInSync()).toEqual({ todo: ['a', 'c', 'd'], doing: ['e'], done: ['b'] })
    expect(undoTypes()).toEqual([])
  })
})
