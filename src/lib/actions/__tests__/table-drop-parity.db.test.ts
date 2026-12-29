/**
 * Rows dragged in the sprint and backlog tables (PUNT-466 #2 to #5, #8).
 *
 *   #2  a drop lands next to the row the user dropped it by, a row the table
 *       SHOWS: rows a filter hides keep their side of it;
 *   #3  a reorder is an undo entry, undone and redone by the code that undoes
 *       a board move;
 *   #4  a selection across sections lands together at the drop position, in
 *       the order the table shows it;
 *   #5  undo of a row sent to another section (dragged, or Move > Top/Bottom)
 *       restores its sprint AND its rank;
 *   #8  an undo or redo the server did not save says so and puts the entry
 *       back.
 *
 * Every case runs the real actions against the real route handlers and the
 * test database (only the session and `apiFetch` are replaced) and compares
 * the board store with the database after every step: the same tickets in
 * the same columns, sections and order, no two on one rank.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'tdrop-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('tdrop-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
// The server fails while it changes the sprint of this ticket: in the middle
// of the transaction, after the ranks and the tickets before it were written
const failing = vi.hoisted(() => ({ sprintChangeOf: null as string | null }))
vi.mock('@/lib/ticket-mutations-server', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/ticket-mutations-server')>()
  return {
    ...original,
    trackSprintChange: (...args: Parameters<typeof original.trackSprintChange>) => {
      if (args[0] === failing.sprintChangeOf) throw new Error('The database went away')
      return original.trackSprintChange(...args)
    },
  }
})
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-table-drop' }))

import { apiFetch } from '@/lib/base-path'
import { dropIndexOver, sectionKey } from '@/lib/section-drop'
import { showToast } from '@/lib/toast'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'
import { dropTicketsInSection, landTicketsInSection } from '../section-move'
import { sendTicketsToSectionEdge } from '../send-to-edge'
import { redoMove, redoSprintMove, undoMove, undoSprintMove } from '../undo-entries'
import { parityHarness } from './parity-harness'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const h = parityHarness({ prefix: 'tdrop', projectKey: 'TDROP' })
const { PROJECT_ID, SPRINT_1, SPRINT_2, COLUMNS, otherTab, ticketId, ids } = h
const TAB = 'tab-table-drop'

const sprintName = (sprintId: string | null) =>
  sprintId === SPRINT_1 ? 'Sprint 1' : sprintId === SPRINT_2 ? 'Sprint 2' : 'Backlog'

interface DropOptions {
  /** The filter of the view: the rows it shows (default: all) */
  shows?: (name: string) => boolean
  /** The target section is sorted by a column header */
  sorted?: boolean
}

/**
 * Drag rows and let go over a row (`over`: its name) or over the section
 * itself (`over`: null, the end of its list): what the backlog page and the
 * sprint view do with a drop.
 */
async function drop(
  names: string[],
  targetSprintId: string | null,
  over: string | null,
  { shows, sorted = false }: DropOptions = {},
) {
  const sections = h.shownSections(shows)
  const target = sections.find((section) => section.id === sectionKey(targetSprintId))
  const result = dropTicketsInSection({
    projectId: PROJECT_ID,
    sections,
    draggedIds: ids(...names),
    target: { sprintId: targetSprintId, name: sprintName(targetSprintId), sprint: null },
    insertAt: dropIndexOver(target, over === null ? null : ticketId(over)),
    positioned: !sorted,
    tabId: TAB,
  })
  return { result, saved: result ? await result.saved : null }
}

const lastEntry = () => useUndoStore.getState().undoStack.at(-1)

/** Ctrl+Z, as keyboard-shortcuts.tsx carries it out; resolves to whether the server saved it. */
function undo(): Promise<boolean> {
  const entry = useUndoStore.getState().popUndo()
  if (!entry) throw new Error('nothing to undo')
  if (entry.action.type === 'move') return undoMove(entry)
  if (entry.action.type === 'sprintMove') return undoSprintMove(entry)
  throw new Error(`unexpected entry ${entry.action.type}`)
}

/** Ctrl+Y, as keyboard-shortcuts.tsx carries it out. */
function redo(): Promise<boolean> {
  const entry = useUndoStore.getState().popRedo()
  if (!entry) throw new Error('nothing to redo')
  if (entry.action.type === 'move') return redoMove(entry)
  if (entry.action.type === 'sprintMove') return redoSprintMove(entry)
  throw new Error(`unexpected entry ${entry.action.type}`)
}

const stacks = () => {
  const { undoStack, redoStack } = useUndoStore.getState()
  const types = (entries: UndoEntry[]) => entries.map((entry) => entry.action.type)
  return { undo: types(undoStack), redo: types(redoStack) }
}

describe('rows dragged in the sprint and backlog tables', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    failing.sprintChangeOf = null
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(apiFetch).mockImplementation((input, init) => h.callRoute(String(input), init))
    await h.setup()
    // Ranks run through the project: a..h, then x y z. The sprint holds s t u.
    await h.seed({ todo: ['s', 't', 'u', 'a', 'b', 'c', 'd', 'e', 'f'], doing: ['x', 'y'] })
    await h.loadBoard()
    await h.inSprint(SPRINT_1, 's', 't', 'u')
    h.clearRequests()
  })

  afterEach(h.cleanup)

  const start = {
    sprint1: ['s', 't', 'u'],
    sprint2: [],
    backlog: ['a', 'b', 'c', 'd', 'e', 'f', 'x', 'y'],
  }

  describe('a drop under a filter (#2)', () => {
    // The backlog shows a, c, e and x; b, d, f and y are filtered out
    const shows = (name: string) => !['b', 'd', 'f', 'y'].includes(name)

    it('lands directly above the visible row it was dropped on', async () => {
      await drop(['e'], null, 'c', { shows })

      // Above c, so below the hidden b: not at the top of the hidden rows
      expect((await h.expectTableInSync()).backlog).toEqual([
        'a',
        'b',
        'e',
        'c',
        'd',
        'f',
        'x',
        'y',
      ])
      expect(h.requests()).toEqual([
        { method: 'PATCH', path: '/tickets/e', body: { beforeTicketId: ticketId('c') } },
      ])
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('dropped below the last visible row lands directly below it', async () => {
      await drop(['a'], null, null, { shows })

      // Below x, the last row shown, and above the hidden y: not at the very bottom
      expect((await h.expectTableInSync()).backlog).toEqual([
        'b',
        'c',
        'd',
        'e',
        'f',
        'x',
        'a',
        'y',
      ])
      expect(h.requests()).toEqual([
        { method: 'PATCH', path: '/tickets/a', body: { afterTicketId: ticketId('x') } },
      ])
    })

    it('a row dragged down past hidden rows lands above the row it was dropped on', async () => {
      await drop(['a'], null, 'x', { shows })

      expect((await h.expectTableInSync()).backlog).toEqual([
        'b',
        'c',
        'd',
        'e',
        'f',
        'a',
        'x',
        'y',
      ])
    })

    it('stays next to the visible row when somebody else ranked hidden rows around it', async () => {
      // Somebody else moves the hidden d up to the top and f above c
      await otherTab.patch('d', { beforeTicketId: ticketId('a') })
      await otherTab.patch('f', { beforeTicketId: ticketId('c') })
      expect(h.storeLists().backlog).toEqual(['d', 'a', 'b', 'f', 'c', 'e', 'x', 'y'])

      await drop(['x'], null, 'c', { shows })

      expect((await h.expectTableInSync()).backlog).toEqual([
        'd',
        'a',
        'b',
        'f',
        'x',
        'c',
        'e',
        'y',
      ])
    })

    it('in a sprint section too, and a row joining it from the backlog', async () => {
      // The sprint shows s and u; t is filtered out
      const sprintShows = (name: string) => name !== 't' && shows(name)

      await drop(['u'], SPRINT_1, 's', { shows: sprintShows })
      expect((await h.expectTableInSync()).sprint1).toEqual(['u', 's', 't'])

      // c joins the sprint below its last visible row (s; t is hidden below it)
      await drop(['c'], SPRINT_1, null, { shows: sprintShows })
      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['u', 's', 'c', 't'])
      expect(lists.backlog).toEqual(['a', 'b', 'd', 'e', 'f', 'x', 'y'])
      expect(showToast.error).not.toHaveBeenCalled()
    })
  })

  describe('a section sorted by a column header', () => {
    it('takes no reorder: the rows are shown where the sort puts them', async () => {
      const { result } = await drop(['e'], null, 'b', { sorted: true })

      expect(result).toBeNull()
      expect(h.requests()).toEqual([])
      expect(stacks().undo).toEqual([])
      expect(await h.expectTableInSync()).toEqual(start)
    })

    it('takes rows from another section, which keep their ranks', async () => {
      // u is dropped on c in the sorted backlog: it joins, and is not ranked
      // at the index it happened to be dropped at
      const { saved } = await drop(['u'], null, 'c', { sorted: true })

      expect(saved).toBe(true)
      expect(h.requests()).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: { placements: [{ ticketIds: ids('u'), sprintId: null }] },
        },
      ])
      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['s', 't'])
      // By rank u comes first: it was ranked above a all along
      expect(lists.backlog).toEqual(['u', 'a', 'b', 'c', 'd', 'e', 'f', 'x', 'y'])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
    })
  })

  describe('a reorder is undone like a board move (#3)', () => {
    it('undo puts the row back, redo moves it again', async () => {
      await drop(['e'], null, 'b')
      const dropped = await h.expectTableInSync()
      expect(dropped.backlog).toEqual(['a', 'e', 'b', 'c', 'd', 'f', 'x', 'y'])
      expect(stacks()).toEqual({ undo: ['move'], redo: [] })

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(stacks()).toEqual({ undo: [], redo: ['move'] })

      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(dropped)
      expect(stacks()).toEqual({ undo: ['move'], redo: [] })

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('several rows: each returns to the row it sat by', async () => {
      await drop(['f', 'b', 'd'], null, 'a')
      expect((await h.expectTableInSync()).backlog).toEqual([
        'b',
        'd',
        'f',
        'a',
        'c',
        'e',
        'x',
        'y',
      ])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
    })

    it('undo after somebody else reordered, created and deleted rows', async () => {
      await drop(['e'], null, 'b')

      await otherTab.patch('a', { afterTicketId: ticketId('y') })
      await otherTab.create('n', 'todo')
      await otherTab.remove('d')

      expect(await undo()).toBe(true)
      // e sat below d, which is gone, and d below c: e is back below c, the
      // nearest row it sat under that is still there (column-restore.ts).
      // What the others did stays.
      const lists = await h.expectTableInSync()
      expect(lists.backlog).toEqual(['b', 'c', 'e', 'f', 'x', 'y', 'a', 'n'])
      expect(lists.sprint1).toEqual(['s', 't', 'u'])
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('undo takes back the rank only: a status somebody gave the row since stays', async () => {
      await drop(['e'], null, 'b')
      // Somebody else starts work on e
      await otherTab.patch('e', { columnId: COLUMNS.doing })

      expect(await undo()).toBe(true)

      expect(h.storeColumn('e')).toBe('doing')
      expect(h.columnNameOf((await h.serverTicket('e')).columnId)).toBe('doing')
      expect((await h.expectTableInSync()).backlog).toEqual(start.backlog)
    })
  })

  describe('a selection across sections lands together (#4)', () => {
    it('at the drop position, in the order the table shows the rows', async () => {
      // t (sprint), b and e (backlog), selected in another order, dropped on d
      const { result } = await drop(['e', 't', 'b'], null, 'd')

      expect(result?.ticketIds).toEqual(ids('t', 'b', 'e'))
      expect(result?.joining.map((ticket) => ticket.id)).toEqual(ids('t'))
      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['s', 'u'])
      expect(lists.backlog).toEqual(['a', 'c', 't', 'b', 'e', 'd', 'f', 'x', 'y'])
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('into a sprint: its own selected rows move to the drop position too', async () => {
      // s and u (sprint) with c (backlog), dropped at the end of the sprint
      await drop(['c', 's'], SPRINT_1, null)

      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['t', 'u', 's', 'c'])
      expect(lists.backlog).toEqual(['a', 'b', 'd', 'e', 'f', 'x', 'y'])
    })

    it('one undo takes all of it back, one redo applies it again', async () => {
      await drop(['e', 't', 'b'], null, 'd')
      const dropped = await h.expectTableInSync()
      expect(stacks()).toEqual({ undo: ['sprintMove'], redo: [] })

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)

      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(dropped)

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('into an empty section: the rows join it in the order shown', async () => {
      await drop(['d', 't', 'a'], SPRINT_2, null)

      const lists = await h.expectTableInSync()
      expect(lists.sprint2).toEqual(['t', 'a', 'd'])
      expect(lists.sprint1).toEqual(['s', 'u'])
    })
  })

  describe('undo of a row sent to another section restores sprint and rank (#5)', () => {
    it('dragged from the backlog into the sprint', async () => {
      await drop(['d'], SPRINT_1, 't')
      const dropped = await h.expectTableInSync()
      expect(dropped.sprint1).toEqual(['s', 'd', 't', 'u'])
      expect(dropped.backlog).toEqual(['a', 'b', 'c', 'e', 'f', 'x', 'y'])
      // The sprint and the neighbour, in one request: no position number
      expect(h.requests()).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: {
            placements: [
              { ticketIds: ids('d'), sprintId: SPRINT_1, beforeTicketId: ticketId('t') },
            ],
          },
        },
      ])

      expect(await undo()).toBe(true)
      // Back between c and e, not at the top of the backlog where its rank
      // among the sprint's rows would show it
      expect(await h.expectTableInSync()).toEqual(start)

      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(dropped)

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('dragged from the sprint to the end of the backlog', async () => {
      await drop(['s'], null, null)
      expect((await h.expectTableInSync()).backlog).toEqual([...start.backlog, 's'])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
    })

    it('sent by Move > Top and Move > Bottom of another section', async () => {
      await sendTicketsToSectionEdge({
        projectId: PROJECT_ID,
        ticketIds: ids('e', 'c'),
        targetSprintId: SPRINT_1,
        targetSprintName: 'Sprint 1',
        position: 'top',
        tabId: TAB,
      })
      const sent = await h.expectTableInSync()
      expect(sent.sprint1).toEqual(['c', 'e', 's', 't', 'u'])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)

      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(sent)
      expect(await undo()).toBe(true)

      await sendTicketsToSectionEdge({
        projectId: PROJECT_ID,
        ticketIds: ids('t'),
        targetSprintId: null,
        targetSprintName: 'Backlog',
        position: 'bottom',
        tabId: TAB,
      })
      expect((await h.expectTableInSync()).backlog).toEqual([...start.backlog, 't'])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('undo after somebody else reordered both sections', async () => {
      await drop(['d'], SPRINT_1, 't')

      // In the backlog a goes to the bottom; in the sprint u goes to the top;
      // a new row appears
      await otherTab.patch('a', { afterTicketId: ticketId('y') })
      await otherTab.patch('u', { beforeTicketId: ticketId('s') })
      await otherTab.create('n', 'todo')

      expect(await undo()).toBe(true)

      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['u', 's', 't'])
      // d is back below c, the row it sat under
      expect(lists.backlog).toEqual(['b', 'c', 'd', 'e', 'f', 'x', 'y', 'a', 'n'])

      expect(await redo()).toBe(true)
      const redone = await h.expectTableInSync()
      // And again below s, the row it was dropped under
      expect(redone.sprint1).toEqual(['u', 's', 'd', 't'])
      expect(redone.backlog).toEqual(['b', 'c', 'e', 'f', 'x', 'y', 'a', 'n'])
      expect(showToast.error).not.toHaveBeenCalled()
    })

    it('undo follows the row it sat under when somebody else moved that row', async () => {
      await drop(['d'], SPRINT_1, 't')
      // Somebody else sends c, the row d sat under, to the bottom of the backlog
      await otherTab.patch('c', { afterTicketId: ticketId('y') })

      expect(await undo()).toBe(true)

      // The rule of every undo of a move: next to the row it sat by, where
      // that row is now. No rank is shared and both sides agree.
      expect((await h.expectTableInSync()).backlog).toEqual([
        'a',
        'b',
        'e',
        'f',
        'x',
        'y',
        'c',
        'd',
      ])
    })

    it('undo leaves out a row somebody else deleted, and keeps a status given since', async () => {
      await drop(['b', 'd'], SPRINT_1, 't')
      await otherTab.remove('b')
      await otherTab.patch('d', { columnId: COLUMNS.doing })

      expect(await undo()).toBe(true)

      const lists = await h.expectTableInSync()
      expect(lists.sprint1).toEqual(['s', 't', 'u'])
      expect(lists.backlog).toEqual(['a', 'c', 'd', 'e', 'f', 'x', 'y'])
      expect(h.storeColumn('d')).toBe('doing')
      expect(showToast.error).not.toHaveBeenCalled()
    })
  })

  describe('a drop the server refuses', () => {
    it('a refused sprint change: the row is shown where it is, and nothing is left to undo', async () => {
      h.refuseRequests((request) => JSON.stringify(request.body).includes('sprintId'))

      const { saved } = await drop(['d'], SPRINT_1, null, { sorted: true })

      expect(saved).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith('Failed to move ticket', expect.anything())
      expect(stacks().undo).toEqual([])
      expect(await h.expectTableInSync()).toEqual(start)
    })

    it('a refused reorder is rolled back', async () => {
      h.refuseRequests(() => true)

      const { saved } = await drop(['e'], null, 'b')

      expect(saved).toBe(false)
      expect(showToast.error).toHaveBeenCalled()
      expect(await h.expectTableInSync()).toEqual(start)
    })
  })

  describe('an undo or redo the server did not save (#8)', () => {
    it('undo of a reorder: says so, puts the entry back, and works when tried again', async () => {
      await drop(['e'], null, 'b')
      const dropped = await h.expectTableInSync()

      h.refuseRequests(() => true)
      expect(await undo()).toBe(false)

      expect(showToast.error).toHaveBeenCalledWith('Could not undo the move', {
        description: 'The server did not save it. Press Ctrl+Z to try again.',
      })
      // Still to undo, not to redo
      expect(stacks()).toEqual({ undo: ['move'], redo: [] })
      // The caller refetches (keyboard-shortcuts.tsx): the table shows what is stored
      await h.refetch()
      expect(await h.expectTableInSync()).toEqual(dropped)

      h.refuseRequests(null)
      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(stacks()).toEqual({ undo: [], redo: ['move'] })
    })

    it('redo of a reorder: the entry stays on the redo stack', async () => {
      await drop(['e'], null, 'b')
      const dropped = await h.expectTableInSync()
      expect(await undo()).toBe(true)

      h.refuseRequests(() => true)
      expect(await redo()).toBe(false)

      expect(showToast.error).toHaveBeenCalledWith('Could not redo the move', {
        description: 'The server did not save it. Press Ctrl+Y to try again.',
      })
      expect(stacks()).toEqual({ undo: [], redo: ['move'] })
      await h.refetch()
      expect(await h.expectTableInSync()).toEqual(start)

      h.refuseRequests(null)
      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(dropped)
    })

    it('undo and redo of a row sent to another section', async () => {
      await drop(['d'], SPRINT_1, 't')
      const dropped = await h.expectTableInSync()

      h.refuseRequests(() => true)
      expect(await undo()).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith('Could not undo the sprint move', {
        description: 'The server did not save it. Press Ctrl+Z to try again.',
      })
      expect(stacks()).toEqual({ undo: ['sprintMove'], redo: [] })
      await h.refetch()
      expect(await h.expectTableInSync()).toEqual(dropped)

      h.refuseRequests(null)
      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)

      h.refuseRequests(() => true)
      expect(await redo()).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith('Could not redo the sprint move', {
        description: 'The server did not save it. Press Ctrl+Y to try again.',
      })
      expect(stacks()).toEqual({ undo: [], redo: ['sprintMove'] })
      await h.refetch()
      expect(await h.expectTableInSync()).toEqual(start)

      h.refuseRequests(null)
      expect(await redo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(dropped)
    })
  })

  describe('a row sent to another section changes sprint and rank together (PUNT-468 #4)', () => {
    const placementRequests = () =>
      h.requests().map((request) => `${request.method} ${request.path}`)

    it('several rows from two sections are one request', async () => {
      await drop(['a', 'u', 'x'], SPRINT_2, null)

      expect(placementRequests()).toEqual(['PATCH /tickets'])
      expect((await h.expectTableInSync()).sprint2).toEqual(['u', 'a', 'x'])
    })

    it('rows sent to a sprint without a position are one request too', async () => {
      const joining = ['a', 'c'].map((name) => ({ ...h.storeTicket(name) }))

      const saved = await landTicketsInSection({
        projectId: PROJECT_ID,
        joining,
        placement: null,
        target: { sprintId: SPRINT_1, name: 'Sprint 1', sprint: null },
        tabId: TAB,
      })

      expect(saved).toBe(true)
      expect(h.requests()).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: { placements: [{ ticketIds: ids('a', 'c'), sprintId: SPRINT_1 }] },
        },
      ])
      expect((await h.expectTableInSync()).backlog).toEqual(['b', 'd', 'e', 'f', 'x', 'y'])
    })

    it('writes the history and the sprint history a PATCH of each ticket writes', async () => {
      // The yardstick: somebody sends e to the sprint with the ticket's own PATCH
      await otherTab.patch('e', { sprintId: SPRINT_1 })
      await otherTab.patch('u', { sprintId: null })

      await drop(['d'], SPRINT_1, 't')
      await drop(['t'], null, null)

      expect(await h.serverActivity('d')).toEqual(await h.serverActivity('e'))
      expect(await h.serverActivity('d')).toEqual(['sprint: null > Sprint 1'])
      expect(await h.serverSprintHistory('d')).toEqual(await h.serverSprintHistory('e'))
      expect(await h.serverSprintHistory('d')).toEqual(['Sprint 1 added'])
      expect(await h.serverActivity('t')).toEqual(await h.serverActivity('u'))
      expect(await h.serverActivity('t')).toEqual(['sprint: Sprint 1 > null'])
    })

    it('a request the server refuses leaves nothing changed', async () => {
      h.refuseRequests(() => true)

      const { saved } = await drop(['d', 'e'], SPRINT_1, 't')

      expect(saved).toBe(false)
      expect(showToast.error).toHaveBeenCalledWith('Failed to move 2 tickets', expect.anything())
      expect(stacks()).toEqual({ undo: [], redo: [] })
      expect(await h.expectTableInSync()).toEqual(start)
    })

    it('a failure in the middle of the transaction leaves nothing changed either', async () => {
      // d's sprint and both ranks are written, then e's sprint change fails
      failing.sprintChangeOf = ticketId('e')

      const { saved } = await drop(['d', 'e'], SPRINT_1, 't')

      expect(saved).toBe(false)
      expect(h.requests()).toHaveLength(1)
      expect(stacks()).toEqual({ undo: [], redo: [] })
      // Neither moved, on the board and in the database; no rank changed
      expect(await h.expectTableInSync()).toEqual(start)
      for (const name of ['d', 'e']) {
        expect(await h.serverActivity(name)).toEqual([])
        expect(await h.serverSprintHistory(name)).toEqual([])
      }
    })

    it('a failed move takes back only itself: what somebody else did meanwhile stays', async () => {
      h.refuseRequests(() => true)
      h.whileNextRequestIsInFlight(async () => {
        await otherTab.patch('b', { sprintId: SPRINT_2 })
      })

      await drop(['d'], SPRINT_1, 't')

      expect(await h.expectTableInSync()).toEqual({
        ...start,
        sprint2: ['b'],
        backlog: ['a', 'c', 'd', 'e', 'f', 'x', 'y'],
      })
    })

    it('undo is one request and takes the history of the move with it; so is redo', async () => {
      await drop(['d', 'u'], SPRINT_2, null)
      const dropped = await h.expectTableInSync()
      expect(await h.serverActivity('d')).toEqual(['sprint: null > Sprint 2'])
      expect(await h.serverActivity('u')).toEqual(['sprint: Sprint 1 > Sprint 2'])
      h.clearRequests()

      expect(await undo()).toBe(true)
      expect(placementRequests()).toEqual(['PATCH /tickets'])
      expect(await h.expectTableInSync()).toEqual(start)
      expect(await h.serverActivity('d')).toEqual([])
      expect(await h.serverActivity('u')).toEqual([])
      h.clearRequests()

      expect(await redo()).toBe(true)
      expect(placementRequests()).toEqual(['PATCH /tickets'])
      expect(await h.expectTableInSync()).toEqual(dropped)
      expect(await h.serverActivity('d')).toEqual(['sprint: null > Sprint 2'])

      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(await h.serverActivity('d')).toEqual([])
      expect(await h.serverActivity('u')).toEqual([])
    })

    it('an undo that fails in the middle of the transaction leaves the move in place', async () => {
      await drop(['d', 'e'], SPRINT_1, 't')
      const dropped = await h.expectTableInSync()
      const history = await h.serverActivity('d')

      failing.sprintChangeOf = ticketId('e')
      expect(await undo()).toBe(false)

      expect(stacks()).toEqual({ undo: ['sprintMove'], redo: [] })
      await h.refetch()
      expect(await h.expectTableInSync()).toEqual(dropped)
      // The token was not spent with the failed try: the next one takes the history back
      expect(await h.serverActivity('d')).toEqual(history)
      failing.sprintChangeOf = null
      expect(await undo()).toBe(true)
      expect(await h.expectTableInSync()).toEqual(start)
      expect(await h.serverActivity('d')).toEqual([])
      expect(await h.serverActivity('e')).toEqual([])
    })
  })

  it('the entries hold who sat where, not two copies of the board (#9)', async () => {
    await drop(['e'], null, 'b')
    await drop(['d'], SPRINT_1, 't')

    for (const entry of useUndoStore.getState().undoStack) {
      const places =
        entry.action.type === 'move'
          ? [entry.action.placesBefore, entry.action.placesAfter]
          : entry.action.type === 'sprintMove'
            ? [entry.action.ranks?.placesBefore, entry.action.ranks?.placesAfter]
            : []
      expect(places).toHaveLength(2)
      for (const board of places) {
        const ticket = board?.flatMap((column) => column.tickets)[0]
        expect(Object.keys(ticket ?? {}).sort()).toEqual([
          'id',
          'number',
          'order',
          'resolution',
          'resolvedAt',
          'updatedAt',
        ])
      }
    }
    expect(lastEntry()?.action.type).toBe('sprintMove')
  })
})
