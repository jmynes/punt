/**
 * Undo takes the history of the change with it, and nothing else can
 * (PUNT-468 #7); undo of an edit made from a tab that was behind restores
 * what the server had, not what the tab showed (PUNT-468 #3).
 *
 * Every case runs the real actions and the real Ctrl+Z / Ctrl+Y dispatcher
 * against the real route handlers and the test database (only the session and
 * `apiFetch` are replaced), reads the ticket's history from the database
 * before the change, after it and after the undo, and compares the board
 * store with the database.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'actundo-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('actundo-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
  rawToast: { dismiss: vi.fn() },
  getEffectiveDuration: (n: number) => n,
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-activity-undo' }))

import { useUpdateTicket } from '@/hooks/queries/use-tickets'
import { requireAuth } from '@/lib/auth-helpers'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'
import { activityTokensIn } from '../activity-tokens'
import { moveTickets, updateTickets } from '../ticket-actions'
import { effectiveTicketChanges, recordTicketEdit } from '../ticket-edits'
import { runRedo, runUndo } from '../undo-dispatch'
import { parityHarness } from './parity-harness'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const h = parityHarness({ prefix: 'actundo', projectKey: 'ACTUNDO' })
const { PROJECT_ID, COLUMNS, otherTab, ticketId } = h
const TAB = 'tab-activity-undo'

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
    await result.current.mutateAsync({
      projectId: PROJECT_ID,
      ticketId: oldTicket.id,
      updates,
      previousTicket: oldTicket,
      undoEntry,
    })
  })
}

/** The activity undo token the server answered this tab's last request with. */
function lastToken(): string {
  const activity = h.answers().at(-1)?._activity as { undoToken?: string } | undefined
  if (typeof activity?.undoToken !== 'string') throw new Error('the answer carried no token')
  return activity.undoToken
}

/** The fields of history entries: "priority", "status", ... */
const fieldsOf = (history: string[]) => history.map((line) => line.split(':')[0])

beforeEach(async () => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'debug').mockImplementation(() => {})
  await h.setup()
  vi.mocked(apiFetch).mockImplementation((url, init) => h.callRoute(String(url), init))
  await h.seed({ todo: ['a', 'b', 'c'], doing: ['d'], done: [] })
  await h.loadBoard()
})

afterEach(async () => {
  await h.cleanup()
})

describe('undo removes the history of the change it reverts', () => {
  it('an edit: after Ctrl+Z the history is exactly what it was before the edit', async () => {
    await otherTab.patch('a', { storyPoints: 3 })
    const before = await h.serverActivity('a')

    await edit({ a: { priority: 'high' } })
    expect(await h.serverActivity('a')).toEqual([...before, 'priority: medium > high'])

    await runUndo()

    expect(h.storeTicket('a').priority).toBe('medium')
    expect(await h.serverActivity('a')).toEqual(before)
    await h.expectInSyncWithoutErrors()
  })

  it('the entries go in the request that reverts: one PATCH, carrying the token', async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()
    h.clearRequests()

    await runUndo()

    expect(h.requests()).toEqual([
      {
        method: 'PATCH',
        path: '/tickets/a',
        body: { priority: 'medium', activityUndoTokens: [token] },
      },
    ])
  })

  it('redo is an ordinary change: it is written to the history, and the next undo removes it again', async () => {
    const before = await h.serverActivity('a')
    await edit({ a: { priority: 'high' } })
    await runUndo()

    await runRedo()
    expect(await h.serverActivity('a')).toEqual([...before, 'priority: medium > high'])
    // The redo was sent without a token: the first one is spent
    expect(h.requests().at(-1)?.body).toEqual({ priority: 'high' })

    await runUndo()
    expect(await h.serverActivity('a')).toEqual(before)
    await h.expectInSyncWithoutErrors()
  })

  it('a move to Done: the status and resolution entries both go', async () => {
    const before = await h.serverActivity('a')

    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: [ticketId('a')],
      toColumnId: COLUMNS.done,
      tabId: TAB,
    })
    expect(fieldsOf(await h.serverActivity('a')).sort()).toEqual(['resolution', 'status'])

    await runUndo()

    expect(await h.serverActivity('a')).toEqual(before)
    expect(await h.expectInSyncWithoutErrors()).toEqual({
      todo: ['a', 'b', 'c'],
      doing: ['d'],
      done: [],
    })
  })

  it('a move of several tickets: every ticket gets its entries back out', async () => {
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: h.ids('a', 'c'),
      toColumnId: COLUMNS.done,
      toIndex: 0,
      tabId: TAB,
    })
    for (const name of ['a', 'c']) {
      expect(fieldsOf(await h.serverActivity(name)).sort()).toEqual(['resolution', 'status'])
    }

    await runUndo()

    expect(await h.serverActivity('a')).toEqual([])
    expect(await h.serverActivity('c')).toEqual([])
    expect(await h.expectInSyncWithoutErrors()).toEqual({
      todo: ['a', 'b', 'c'],
      doing: ['d'],
      done: [],
    })

    // Redo writes them again, undo removes them again
    await runRedo()
    expect(fieldsOf(await h.serverActivity('c')).sort()).toEqual(['resolution', 'status'])
    await runUndo()
    expect(await h.serverActivity('c')).toEqual([])
    await h.expectInSyncWithoutErrors()
  })

  it('an edit of several tickets at once: each ticket has its own token', async () => {
    await edit({ a: { priority: 'low' }, b: { priority: 'low' }, c: { storyPoints: 5 } })
    const [entry] = useUndoStore.getState().undoStack
    expect(entry.activityTokens?.map((t) => t.ticketId)).toEqual(h.ids('a', 'b', 'c'))

    await runUndo()

    for (const name of ['a', 'b', 'c']) expect(await h.serverActivity(name)).toEqual([])
    await h.expectInSyncWithoutErrors()
  })

  it('an edit saved from the drawer', async () => {
    await drawerSave('a', { resolution: "Won't Fix" })
    expect(fieldsOf(await h.serverActivity('a')).sort()).toEqual(['resolution', 'status'])

    await runUndo()

    expect(await h.serverActivity('a')).toEqual([])
    expect(await h.expectInSyncWithoutErrors()).toEqual({
      todo: ['a', 'b', 'c'],
      doing: ['d'],
      done: [],
    })
  })
})

describe('history cannot be removed on its own', () => {
  it('there is no endpoint that deletes history entries', () => {
    expect(
      existsSync('src/app/api/projects/[projectId]/tickets/[ticketId]/activity/batch-delete'),
    ).toBe(false)
    // ...and nothing in the app asks for one
    const sources = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sources(path)
        return /\.tsx?$/.test(name) ? [path] : []
      })
    const asking = sources('src').filter((path) =>
      /activity\/batch-delete|deleteActivityEntries/.test(readFileSync(path, 'utf8')),
    )
    expect(asking).toEqual([])
  })

  it('a request with a valid token that does not revert the change removes nothing', async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()
    const history = await h.serverActivity('a')

    // Forged: the token of the priority change, on a request that changes the title
    const response = await h.send('PATCH', '/tickets/a', {
      title: 'Renamed',
      activityUndoTokens: [token],
    })

    expect(response.status).toBe(200)
    expect(await h.serverActivity('a')).toEqual([...history, 'title: a > Renamed'])
    expect((await h.serverTicket('a')).priority).toBe('high')
  })

  it('nor does one that sets the field to something else than it was', async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()

    await h.send('PATCH', '/tickets/a', { priority: 'low', activityUndoTokens: [token] })

    expect(await h.serverActivity('a')).toEqual(['priority: medium > high', 'priority: high > low'])
  })

  it('nor one with no change at all', async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()

    const response = await h.send('PATCH', '/tickets/a', { activityUndoTokens: [token] })

    expect(response.status).toBe(200)
    expect(await h.serverActivity('a')).toEqual(['priority: medium > high'])
  })

  it('a token works once: sent again with a reverting request it removes nothing', async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()
    // Spent on a request that reverts nothing
    await h.send('PATCH', '/tickets/a', { title: 'Renamed', activityUndoTokens: [token] })

    await h.send('PATCH', '/tickets/a', { priority: 'medium', activityUndoTokens: [token] })

    // An ordinary change: the entry stays and the reversal is written
    expect(await h.serverActivity('a')).toEqual([
      'priority: medium > high',
      'title: a > Renamed',
      'priority: high > medium',
    ])
  })

  it("a token of another ticket's change removes nothing", async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()
    await edit({ b: { priority: 'high' } })

    const response = await h.send('PATCH', '/tickets/b', {
      priority: 'medium',
      activityUndoTokens: [token],
    })

    expect(response.status).toBe(200)
    expect(await h.serverActivity('a')).toEqual(['priority: medium > high'])
    expect(await h.serverActivity('b')).toEqual([
      'priority: medium > high',
      'priority: high > medium',
    ])
  })

  it("somebody else's token is refused, and the request with it", async () => {
    await edit({ a: { priority: 'high' } })
    const token = lastToken()

    vi.mocked(requireAuth).mockResolvedValueOnce({ id: 'someone-else', name: 'Other' } as never)
    const response = await h.send('PATCH', '/tickets/a', {
      priority: 'medium',
      activityUndoTokens: [token],
    })

    expect(response.status).toBe(403)
    expect(await h.serverActivity('a')).toEqual(['priority: medium > high'])
    expect((await h.serverTicket('a')).priority).toBe('high')
  })

  it('a made-up token is refused', async () => {
    const response = await h.send('PATCH', '/tickets/a', {
      priority: 'high',
      activityUndoTokens: ['u1.bm90.YSB0b2tlbg'],
    })

    expect(response.status).toBe(400)
    expect((await h.serverTicket('a')).priority).toBe('medium')
  })

  it('the placement request obeys the same rule', async () => {
    await moveTickets({
      projectId: PROJECT_ID,
      ticketIds: h.ids('a', 'c'),
      toColumnId: COLUMNS.doing,
      tabId: TAB,
    })
    const tokens = activityTokensIn(h.answers().at(-1)).map((t) => t.undoToken)
    expect(tokens).toHaveLength(2)

    // Forged: both tokens on a placement that only reorders
    const response = await h.send('PATCH', '/tickets', {
      ticketIds: h.ids('a', 'c'),
      beforeTicketId: ticketId('d'),
      activityUndoTokens: tokens,
    })

    expect(response.status).toBe(200)
    expect(fieldsOf(await h.serverActivity('a'))).toEqual(['status'])
    expect(fieldsOf(await h.serverActivity('c'))).toEqual(['status'])
  })
})

describe('who may take history back', () => {
  it('only the ticket route: the shared update takes no tokens from a request body', async () => {
    // The chat tool, the git hook and the webhook call updateTicket() with
    // this schema's data. The tokens are a field of the route's own schema
    // and reach updateTicket() as an option, verified against the session.
    const { updateTicketSchema } = await import('@/lib/ticket-update')
    expect(Object.keys(updateTicketSchema.shape)).not.toContain('activityUndoTokens')
    expect(updateTicketSchema.safeParse({ activityUndoTokens: ['x'] }).data).toEqual({})

    for (const caller of [
      'src/lib/chat/executor.ts',
      'src/app/api/integrations/git-hook/route.ts',
      'src/app/api/webhooks/github/route.ts',
    ]) {
      expect(readFileSync(caller, 'utf8'), caller).not.toMatch(/activityUndoTokens/)
    }
  })
})

describe('undo after somebody else changed the same field in between', () => {
  it('restores the field as before, keeps the history and writes the reversal', async () => {
    await edit({ a: { priority: 'high' } })
    // Another session changes the priority, and changes it back
    await otherTab.patch('a', { priority: 'critical' })
    await otherTab.patch('a', { priority: 'high' })

    await runUndo()

    expect(h.storeTicket('a').priority).toBe('medium')
    expect(await h.serverActivity('a')).toEqual([
      'priority: medium > high',
      'priority: high > critical',
      'priority: critical > high',
      'priority: high > medium',
    ])
    await h.expectInSyncWithoutErrors()
  })

  it('when the field no longer has the value the edit gave it: the same', async () => {
    await edit({ a: { priority: 'high' } })
    await otherTab.patch('a', { priority: 'critical' })

    await runUndo()

    expect(await h.serverActivity('a')).toEqual([
      'priority: medium > high',
      'priority: high > critical',
      'priority: critical > medium',
    ])
    await h.expectInSyncWithoutErrors()
  })

  it("somebody else's change of another field does not keep the entries", async () => {
    await edit({ a: { priority: 'high' } })
    await otherTab.patch('a', { storyPoints: 8 })

    await runUndo()

    expect(await h.serverActivity('a')).toEqual(['storyPoints: null > 8'])
    await h.expectInSyncWithoutErrors()
  })
})

describe('undo of an edit made from a tab that was behind', () => {
  it('returns the ticket to the column it had on the server, not the one this tab showed', async () => {
    // Another session moved a to In Progress; this tab still shows it in To Do
    await otherTab.patchUnseen('a', { columnId: COLUMNS.doing })
    const before = await h.serverActivity('a')
    expect(h.storeColumn('a')).toBe('todo')

    await edit({ a: { resolution: 'Done' } })
    expect(h.storeColumn('a')).toBe('done')

    await runUndo()

    // In Progress is where the ticket was when it was resolved
    expect(h.columnNameOf((await h.serverTicket('a')).columnId)).toBe('doing')
    expect(h.storeColumn('a')).toBe('doing')
    expect((await h.serverTicket('a')).resolution).toBeNull()
    // ...and the history of the edit is gone: the server's own change is reverted exactly
    expect(await h.serverActivity('a')).toEqual(before)
    expect(showToast.error).not.toHaveBeenCalled()

    await h.refetch()
    expect(await h.expectInSync()).toEqual({ todo: ['b', 'c'], doing: ['d', 'a'], done: [] })
  })

  it('redo resolves it again, and undo returns it to that column again', async () => {
    await otherTab.patchUnseen('a', { columnId: COLUMNS.doing })
    await edit({ a: { resolution: 'Done' } })
    await runUndo()

    await runRedo()
    expect(h.columnNameOf((await h.serverTicket('a')).columnId)).toBe('done')
    expect((await h.serverTicket('a')).resolution).toBe('Done')

    await runUndo()
    expect(h.columnNameOf((await h.serverTicket('a')).columnId)).toBe('doing')
    expect((await h.serverTicket('a')).resolution).toBeNull()
    await h.refetch()
    await h.expectInSync()
  })

  it('a ticket that was resolved already keeps the resolution it had on the server', async () => {
    // Another session resolved a as Done; this tab still shows it open in To Do
    await otherTab.patchUnseen('a', { resolution: 'Done' })

    await drawerSave('a', { resolution: "Won't Fix" })
    await runUndo()

    const stored = await h.serverTicket('a')
    expect(stored.resolution).toBe('Done')
    expect(h.columnNameOf(stored.columnId)).toBe('done')
    expect(h.storeTicket('a').resolution).toBe('Done')
    expect(h.storeColumn('a')).toBe('done')
  })
})
