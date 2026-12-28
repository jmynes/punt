/**
 * An edit sends what the user changed, and nothing this tab merely shows
 * (PUNT-466 #1).
 *
 * A tab can be behind: its event stream dropped, or the other session's
 * change is still on its way. If an edit of the priority also sent the column
 * and the resolution the tab shows "to be sure", it would move the ticket
 * back to where this tab last saw it and reopen it. So every edit path sends
 * the user's change alone; the server couples resolution and status for the
 * ticket as it is stored, and the board takes over what the server decided.
 *
 * Every case runs the real actions against the real route handlers and the
 * test database (only the session and `apiFetch` are replaced), with another
 * session whose changes this tab has NOT seen, and then compares the board
 * store with the database.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'sedit-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('sedit-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-stale-edit' }))

import { useUpdateTicket } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { db } from '@/lib/db'
import { useBoardStore } from '@/stores/board-store'
import type { TicketWithRelations } from '@/types'
import { updateTickets } from '../ticket-actions'
import { effectiveTicketChanges, recordTicketEdit } from '../ticket-edits'
import { parityHarness } from './parity-harness'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const h = parityHarness({ prefix: 'sedit', projectKey: 'SEDIT' })
const { PROJECT_ID, COLUMNS, otherTab, ticketId } = h
const TAB = 'tab-stale-edit'

/**
 * `name` was resolved a while ago. The server dates a resolution itself and
 * takes no date from a request, so the test moves the date back in the
 * database, where the other session's request left it at "now".
 */
const RESOLVED_ON = '2026-01-05T10:00:00.000Z'
async function resolvedAWhileAgo(name: string) {
  await db.ticket.update({
    where: { id: ticketId(name) },
    data: { resolvedAt: new Date(RESOLVED_ON) },
  })
}

/** The context menu, the bulk edit dialog: fields through the `updateTickets` action. */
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
  recordTicketEdit(PROJECT_ID, oldTicket, changes)
  await act(async () => {
    await result.current.mutateAsync({
      projectId: PROJECT_ID,
      ticketId: oldTicket.id,
      updates,
      previousTicket: oldTicket,
    })
  })
}

/** The bodies of the PATCH requests this tab sent for a ticket. */
const sentFor = (name: string) =>
  h
    .requests()
    .filter((request) => request.method === 'PATCH' && request.path === `/tickets/${name}`)
    .map((request) => request.body)

/** Where the ticket is and how it is resolved: in the store, and in the database. */
async function ticketBothSides(name: string) {
  const stored = await h.serverTicket(name)
  const shown = h.storeTicket(name)
  const side = (
    column: string,
    ticket: { priority: string; resolution: string | null; resolvedAt: Date | string | null },
  ) => ({
    column,
    priority: ticket.priority,
    resolution: ticket.resolution,
    resolvedAt: ticket.resolvedAt === null ? null : new Date(ticket.resolvedAt).getTime(),
  })
  return {
    store: side(h.storeColumn(name), shown),
    server: side(h.columnNameOf(stored.columnId), stored),
  }
}

describe('an edit from a tab that is behind', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockImplementation((input, init) => h.callRoute(String(input), init))
    await h.setup()
    await h.seed({ todo: ['a', 'b', 'c', 'd'], doing: ['x', 'y'], done: ['z'] })
    await h.loadBoard()
  })

  afterEach(h.cleanup)

  describe('a field edit (context menu, bulk edit, keyboard)', () => {
    it('sends the changed field only', async () => {
      await edit({ b: { priority: 'high' } })

      expect(sentFor('b')).toEqual([{ priority: 'high' }])
      await h.expectInSyncWithoutErrors()
    })

    it('does not move the ticket back to where this tab last saw it', async () => {
      // Somebody else starts work on b; this tab still shows it in To Do
      await otherTab.patchUnseen('b', { columnId: COLUMNS.doing })
      expect(h.storeColumn('b')).toBe('todo')

      await edit({ b: { priority: 'high' } })

      expect(sentFor('b')).toEqual([{ priority: 'high' }])
      const b = await ticketBothSides('b')
      expect(b.server).toMatchObject({ column: 'doing', priority: 'high' })
      // The answer told this tab where the ticket is
      expect(b.store).toEqual(b.server)

      await h.refetch()
      expect((await h.expectInSyncWithoutErrors()).doing).toEqual(['x', 'y', 'b'])
    })

    it('does not reopen a ticket somebody else resolved', async () => {
      await otherTab.patchUnseen('b', { resolution: "Won't Fix" })
      const resolved = await h.serverTicket('b')
      expect(h.columnNameOf(resolved.columnId)).toBe('done')

      await edit({ b: { priority: 'high' } })

      const b = await ticketBothSides('b')
      expect(b.server).toEqual({
        column: 'done',
        priority: 'high',
        resolution: "Won't Fix",
        resolvedAt: resolved.resolvedAt?.getTime(),
      })
      expect(b.store).toEqual(b.server)

      await h.refetch()
      await h.expectInSyncWithoutErrors()
    })

    it('does not resolve again a ticket somebody else reopened', async () => {
      // z is Done here; somebody else takes it back to In Progress
      await otherTab.patchUnseen('z', { columnId: COLUMNS.doing })

      await edit({ z: { storyPoints: 5 } })

      expect(sentFor('z')).toEqual([{ storyPoints: 5 }])
      const z = await ticketBothSides('z')
      expect(z.server).toMatchObject({ column: 'doing', resolution: null, resolvedAt: null })
      expect(z.store).toEqual(z.server)

      await h.refetch()
      await h.expectInSyncWithoutErrors()
    })

    it('a bulk edit sends each ticket its changed fields only', async () => {
      await otherTab.patchUnseen('a', { columnId: COLUMNS.doing })
      await otherTab.patchUnseen('c', { resolution: 'Done' })

      await edit({
        a: { priority: 'critical', storyPoints: 3 },
        c: { priority: 'critical', storyPoints: 3 },
        d: { priority: 'critical', storyPoints: 3 },
      })

      for (const name of ['a', 'c', 'd']) {
        expect(sentFor(name)).toEqual([{ priority: 'critical', storyPoints: 3 }])
      }
      expect((await ticketBothSides('a')).store.column).toBe('doing')
      expect((await ticketBothSides('c')).store).toMatchObject({
        column: 'done',
        resolution: 'Done',
      })

      await h.refetch()
      expect(await h.expectInSyncWithoutErrors()).toEqual({
        todo: ['b', 'd'],
        doing: ['x', 'y', 'a'],
        done: ['z', 'c'],
      })
    })
  })

  describe('a resolution', () => {
    it('with nobody else around: the server couples it, as the board showed', async () => {
      await edit({ b: { resolution: 'Done' } })

      // The resolution alone: no column, no date from this browser's clock
      expect(sentFor('b')).toEqual([{ resolution: 'Done' }])
      const b = await ticketBothSides('b')
      expect(b.server).toMatchObject({ column: 'done', resolution: 'Done' })
      expect(b.server.resolvedAt).not.toBeNull()
      // No refetch: the board holds the server's date, column and rank
      expect((await h.expectInSyncWithoutErrors()).done).toEqual(['z', 'b'])
    })

    it('set on a ticket somebody else already moved to Done', async () => {
      // Somebody else finished b a while ago and ranked it above z
      await otherTab.patchUnseen('b', { columnId: COLUMNS.done, beforeTicketId: ticketId('z') })
      await resolvedAWhileAgo('b')
      const done = await h.serverTicket('b')
      expect(done.resolution).toBe('Done')
      expect(h.storeColumn('b')).toBe('todo')

      // This tab, still showing b in To Do, resolves it as a duplicate
      await edit({ b: { resolution: 'Duplicate' } })

      expect(sentFor('b')).toEqual([{ resolution: 'Duplicate' }])
      const b = await ticketBothSides('b')
      // The server's decision: the resolution changes; the ticket stays where
      // the other session put it and keeps the date it was resolved on
      expect(b.server).toEqual({
        column: 'done',
        priority: 'medium',
        resolution: 'Duplicate',
        resolvedAt: new Date(RESOLVED_ON).getTime(),
      })
      expect(b.store).toEqual(b.server)
      expect((await h.serverTicket('b')).order).toBe(done.order)

      await h.refetch()
      expect((await h.expectInSyncWithoutErrors()).done).toEqual(['b', 'z'])
    })

    it('set on a ticket somebody else moved to another column', async () => {
      await otherTab.patchUnseen('b', { columnId: COLUMNS.doing })

      await edit({ b: { resolution: 'Done' } })

      const b = await ticketBothSides('b')
      expect(b.server).toMatchObject({ column: 'done', resolution: 'Done' })
      expect(b.store).toEqual(b.server)

      await h.refetch()
      expect((await h.expectInSyncWithoutErrors()).done).toEqual(['z', 'b'])
    })

    it('cleared on a ticket somebody else already reopened', async () => {
      await otherTab.patchUnseen('z', { columnId: COLUMNS.todo, afterTicketId: ticketId('a') })

      await edit({ z: { resolution: null } })

      expect(sentFor('z')).toEqual([{ resolution: null }])
      const z = await ticketBothSides('z')
      expect(z.server).toMatchObject({ column: 'todo', resolution: null, resolvedAt: null })
      expect(z.store).toEqual(z.server)

      await h.refetch()
      expect((await h.expectInSyncWithoutErrors()).todo).toEqual(['a', 'z', 'b', 'c', 'd'])
    })
  })

  describe('the ticket drawer', () => {
    it('sends the changed field only, and leaves the ticket where somebody else put it', async () => {
      await otherTab.patchUnseen('b', { columnId: COLUMNS.doing })

      await drawerSave('b', { priority: 'high', updatedAt: new Date() })

      expect(sentFor('b')).toEqual([{ priority: 'high' }])
      const b = await ticketBothSides('b')
      expect(b.server).toMatchObject({ column: 'doing', priority: 'high' })
      expect(b.store).toEqual(b.server)

      await h.refetch()
      await h.expectInSyncWithoutErrors()
    })

    it('a resolution is sent without the column or a date', async () => {
      await drawerSave('b', { resolution: 'Done' })

      expect(sentFor('b')).toEqual([{ resolution: 'Done' }])
      expect((await h.expectInSyncWithoutErrors()).done).toEqual(['z', 'b'])
    })

    it('a status change does not overwrite the resolution somebody else gave', async () => {
      // Somebody else closed b as "Won't Fix"; this tab still shows it open
      await otherTab.patchUnseen('b', { resolution: "Won't Fix" })
      await resolvedAWhileAgo('b')

      // Here it is dragged to Done in the drawer's status field
      await drawerSave('b', { columnId: COLUMNS.done })

      // The column alone: no "Done" resolution worked out from what this tab shows
      expect(sentFor('b')).toEqual([{ columnId: COLUMNS.done }])
      const b = await ticketBothSides('b')
      expect(b.server).toEqual({
        column: 'done',
        priority: 'medium',
        resolution: "Won't Fix",
        resolvedAt: new Date(RESOLVED_ON).getTime(),
      })
      expect(b.store).toEqual(b.server)

      await h.refetch()
      await h.expectInSyncWithoutErrors()
    })
  })
})
