/**
 * The board store and the server must agree on every ticket position.
 *
 * Each case runs a real UI action (the functions drag-and-drop, the context
 * menu, the keyboard and the table views call) against the real route handlers
 * and the real test database: only the session and `apiFetch` are replaced,
 * the latter by a direct call into the handlers. Afterwards the optimistic
 * board in the store is compared with what the database holds: the same
 * tickets in every column, in the same order, with the same position numbers.
 * If they differ, the board would jump on the next reload.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'move-parity-test-project'
const PROJECT_KEY = 'MPAR'
const USER_ID = 'move-parity-test-user'
const SPRINT_ID = 'move-parity-test-sprint'
const COLUMNS = { todo: 'mpar-col-todo', doing: 'mpar-col-doing', done: 'mpar-col-done' }
type ColumnName = keyof typeof COLUMNS
const TAB = 'tab-parity'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'move-parity-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('move-parity-test-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-parity' }))

import { PATCH as PATCH_ONE } from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import { GET as LIST, PATCH as PATCH_MANY } from '@/app/api/projects/[projectId]/tickets/route'
import { apiFetch } from '@/lib/base-path'
import { edgePlacement } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { persistColumnRestore } from '../column-restore'
import {
  moveTickets,
  rankTicketGroups,
  rankTickets,
  reorderTickets,
  updateTickets,
} from '../ticket-actions'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ticketId = (name: string) => `mpar-${name}`
const ticketName = (id: string) => id.replace(/^mpar-/, '')
const ids = (...names: string[]) => names.map(ticketId)

/** Every request the actions made, for the assertions on what is sent. */
let requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = []

/** `apiFetch`, answered by the route handlers instead of the network. */
async function callRoute(url: string, init: RequestInit = {}): Promise<Response> {
  const method = init.method ?? 'GET'
  const path = url.replace(/^\/api\/projects\/[^/]+/, '')
  const request = new Request(`http://localhost${url}`, init)
  requests.push({
    method,
    path: path.replace(/mpar-/g, ''),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
  })

  if (path === '/tickets' && method === 'GET') {
    return LIST(request, { params: Promise.resolve({ projectId: PROJECT_KEY }) })
  }
  if (path === '/tickets' && method === 'PATCH') {
    return PATCH_MANY(request, { params: Promise.resolve({ projectId: PROJECT_KEY }) })
  }
  const single = path.match(/^\/tickets\/([^/]+)$/)
  if (single && method === 'PATCH') {
    return PATCH_ONE(request, {
      params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: single[1] }),
    })
  }
  throw new Error(`Unexpected request: ${method} ${url}`)
}

let nextNumber = 1

/**
 * Create tickets. Names alone are ranked in the order listed, through the
 * whole project; `[name, order]` sets the stored position; `[name, order,
 * 'sprint']` also puts the ticket in the sprint.
 */
async function seed(
  layout: Partial<
    Record<ColumnName, Array<string | [string, number] | [string, number, 'sprint']>>
  >,
) {
  let nextOrder = 0
  const data = []
  for (const [column, tickets] of Object.entries(layout) as Array<
    [ColumnName, Array<string | [string, number] | [string, number, 'sprint']>]
  >) {
    for (const entry of tickets) {
      const [name, order, sprint] = typeof entry === 'string' ? [entry, nextOrder] : entry
      nextOrder = Math.max(nextOrder, order + 1)
      data.push({
        id: ticketId(name),
        title: name,
        number: nextNumber++,
        order,
        projectId: PROJECT_ID,
        columnId: COLUMNS[column],
        sprintId: sprint ? SPRINT_ID : null,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, data.length)),
      })
    }
  }
  await db.ticket.createMany({ data })
}

/** Load the board into the store the way the app does: from GET /tickets. */
async function loadBoard() {
  const response = await callRoute(`/api/projects/${PROJECT_ID}/tickets`)
  const tickets = (await response.json()) as TicketWithRelations[]
  const columns: ColumnWithTickets[] = (Object.keys(COLUMNS) as ColumnName[]).map(
    (name, order) => ({
      id: COLUMNS[name],
      name: name === 'todo' ? 'To Do' : name === 'doing' ? 'In Progress' : 'Done',
      order,
      projectId: PROJECT_ID,
      tickets: [],
    }),
  )
  useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
  useBoardStore.getState().syncTicketsFromAPI(PROJECT_ID, tickets)
  requests = []
}

type Board = Record<ColumnName, Array<[name: string, order: number]>>

function emptyBoard(): Board {
  return { todo: [], doing: [], done: [] }
}

function columnNameOf(columnId: string): ColumnName {
  const name = (Object.keys(COLUMNS) as ColumnName[]).find((key) => COLUMNS[key] === columnId)
  if (!name) throw new Error(`Unknown column ${columnId}`)
  return name
}

/** The board as the store shows it: each column's cards with their positions. */
function storeBoard(): Board {
  const board = emptyBoard()
  for (const column of useBoardStore.getState().getColumns(PROJECT_ID)) {
    board[columnNameOf(column.id)] = column.tickets.map((t) => [ticketName(t.id), t.order])
  }
  return board
}

/** The board as the database holds it, sorted the way a reload shows it. */
async function serverBoard(): Promise<Board> {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID },
    select: { id: true, columnId: true, order: true },
    orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
  })
  const board = emptyBoard()
  for (const ticket of tickets) {
    board[columnNameOf(ticket.columnId)].push([ticketName(ticket.id), ticket.order])
  }
  return board
}

function names(column: Array<[string, number]>) {
  return column.map(([name]) => name)
}

/**
 * The store and the database agree, no column has two tickets on one
 * position, and the project's ranks are 0..n-1. Returns the board.
 */
async function expectInSync(): Promise<Record<ColumnName, string[]>> {
  const server = await serverBoard()
  expect(storeBoard()).toEqual(server)

  const orders = Object.values(server)
    .flat()
    .map(([, order]) => order)
    .sort((a, b) => a - b)
  expect(orders).toEqual(orders.map((_, index) => index))

  expect(showToast.error).not.toHaveBeenCalled()
  return { todo: names(server.todo), doing: names(server.doing), done: names(server.done) }
}

function snapshot(): ColumnWithTickets[] {
  return useBoardStore
    .getState()
    .getColumns(PROJECT_ID)
    .map((column) => ({ ...column, tickets: column.tickets.map((t) => ({ ...t })) }))
}

function lastMoveEntry() {
  const entry = useUndoStore.getState().undoStack.at(-1)
  if (entry?.action.type !== 'move') throw new Error('expected a move entry')
  const { originalColumns, afterColumns, moves } = entry.action
  if (!originalColumns || !afterColumns) throw new Error('expected column snapshots')
  return { originalColumns, afterColumns, moves }
}

/** What Ctrl+Z does for a move: swap the snapshot in, then tell the server. */
async function undoLastMove() {
  const { originalColumns, moves } = lastMoveEntry()
  const current = snapshot()
  useBoardStore.getState().setColumns(
    PROJECT_ID,
    originalColumns.map((column) => ({
      ...column,
      tickets: column.tickets.map((t) => ({ ...t })),
    })),
  )
  await persistColumnRestore(PROJECT_ID, originalColumns, current, moves)
}

/** What Ctrl+Y does for a move that was undone. */
async function redoLastMove() {
  const { afterColumns, moves } = lastMoveEntry()
  const current = snapshot()
  useBoardStore.getState().setColumns(
    PROJECT_ID,
    afterColumns.map((column) => ({ ...column, tickets: column.tickets.map((t) => ({ ...t })) })),
  )
  await persistColumnRestore(PROJECT_ID, afterColumns, current, moves)
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('the board store and the server agree on ticket positions', () => {
  beforeEach(async () => {
    await cleanup()
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockImplementation((input, init) => callRoute(String(input), init))
    nextNumber = 1
    requests = []
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    await db.user.create({
      data: { id: USER_ID, username: 'move-parity-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Move parity',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: COLUMNS.todo, name: 'To Do', order: 0 },
            { id: COLUMNS.doing, name: 'In Progress', order: 1 },
            { id: COLUMNS.done, name: 'Done', order: 2 },
          ],
        },
        sprints: { create: { id: SPRINT_ID, name: 'Sprint 1', number: 1, status: 'active' } },
      },
    })
  })

  afterEach(cleanup)

  describe('dragging one card to another column', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['x', 'y', 'z'] })
      await loadBoard()
    })

    it('to the top', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b'),
        toColumnId: COLUMNS.doing,
        toIndex: 0,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c'],
        doing: ['b', 'x', 'y', 'z'],
        done: [],
      })
    })

    it('to the middle', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b'),
        toColumnId: COLUMNS.doing,
        toIndex: 2,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c'],
        doing: ['x', 'y', 'b', 'z'],
        done: [],
      })
    })

    it('to the bottom', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('a'),
        toColumnId: COLUMNS.doing,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['b', 'c'],
        doing: ['x', 'y', 'z', 'a'],
        done: [],
      })
    })

    it('into an empty column', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b'),
        toColumnId: COLUMNS.done,
        toIndex: 0,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c'],
        doing: ['x', 'y', 'z'],
        done: ['b'],
      })
    })

    it('sends one request that names the neighbouring card, never a position number', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b'),
        toColumnId: COLUMNS.doing,
        toIndex: 1,
        tabId: TAB,
      })

      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/tickets/b',
          body: { columnId: COLUMNS.doing, beforeTicketId: ticketId('y') },
        },
      ])
    })
  })

  describe('dragging one card within its column', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c', 'd'], doing: ['x'] })
      await loadBoard()
    })

    it('to the top', async () => {
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('c'),
        targetIndex: 0,
        tabId: TAB,
      })

      expect((await expectInSync()).todo).toEqual(['c', 'a', 'b', 'd'])
      // One request for the whole reorder, not one per card of the column
      expect(requests).toEqual([
        { method: 'PATCH', path: '/tickets/c', body: { beforeTicketId: ticketId('a') } },
      ])
    })

    it('to the middle', async () => {
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('a'),
        targetIndex: 2,
        tabId: TAB,
      })

      expect((await expectInSync()).todo).toEqual(['b', 'c', 'a', 'd'])
    })

    it('to the bottom', async () => {
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('b'),
        targetIndex: 3,
        tabId: TAB,
      })

      expect((await expectInSync()).todo).toEqual(['a', 'c', 'd', 'b'])
    })
  })

  describe('dragging several cards', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c', 'd', 'e'], doing: ['x', 'y', 'z'] })
      await loadBoard()
    })

    it('selected in display order', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b', 'c', 'e'),
        toColumnId: COLUMNS.doing,
        toIndex: 1,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['a', 'd'],
        doing: ['x', 'b', 'c', 'e', 'y', 'z'],
        done: [],
      })
    })

    it('selected out of display order land in the order the board showed them', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('e', 'a', 'c'),
        toColumnId: COLUMNS.doing,
        toIndex: 0,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['b', 'd'],
        doing: ['a', 'c', 'e', 'x', 'y', 'z'],
        done: [],
      })
      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: {
            ticketIds: ids('a', 'c', 'e'),
            toColumnId: COLUMNS.doing,
            beforeTicketId: ticketId('x'),
          },
        },
      ])
    })

    it('from two columns into a third', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('y', 'd', 'a'),
        toColumnId: COLUMNS.done,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['b', 'c', 'e'],
        doing: ['x', 'z'],
        done: ['a', 'd', 'y'],
      })
    })

    it('within their column', async () => {
      // Dropped above the card at index 1 of the column (b)
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('e', 'c'),
        targetIndex: 1,
        tabId: TAB,
      })

      expect((await expectInSync()).todo).toEqual(['a', 'c', 'e', 'b', 'd'])
    })

    it('within their column, to the bottom', async () => {
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('a', 'c'),
        targetIndex: 5,
        tabId: TAB,
      })

      expect((await expectInSync()).todo).toEqual(['b', 'd', 'e', 'a', 'c'])
    })
  })

  describe('undo and redo', () => {
    beforeEach(async () => {
      await seed({ todo: ['a', 'b', 'c', 'd', 'e'], doing: ['x', 'y', 'z'] })
      await loadBoard()
    })

    it('of a single move', async () => {
      const start = await expectInSync()
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('c'),
        toColumnId: COLUMNS.doing,
        toIndex: 1,
        tabId: TAB,
      })
      const moved = await expectInSync()
      expect(moved.doing).toEqual(['x', 'c', 'y', 'z'])

      await undoLastMove()
      expect(await expectInSync()).toEqual(start)

      await redoLastMove()
      expect(await expectInSync()).toEqual(moved)
    })

    it('of a move of several cards that were not next to each other', async () => {
      const start = await expectInSync()
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('e', 'a', 'c'),
        toColumnId: COLUMNS.doing,
        toIndex: 2,
        tabId: TAB,
      })
      const moved = await expectInSync()
      expect(moved).toEqual({ todo: ['b', 'd'], doing: ['x', 'y', 'a', 'c', 'e', 'z'], done: [] })

      await undoLastMove()
      expect(await expectInSync()).toEqual(start)

      await redoLastMove()
      expect(await expectInSync()).toEqual(moved)

      await undoLastMove()
      expect(await expectInSync()).toEqual(start)
    })

    it('of a reorder within a column', async () => {
      const start = await expectInSync()
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.todo,
        ticketIds: ids('e', 'b'),
        targetIndex: 0,
        tabId: TAB,
      })
      const moved = await expectInSync()
      expect(moved.todo).toEqual(['b', 'e', 'a', 'c', 'd'])

      await undoLastMove()
      expect(await expectInSync()).toEqual(start)

      await redoLastMove()
      expect(await expectInSync()).toEqual(moved)
    })

    it('of a move into the done column restores the resolution too', async () => {
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('b'),
        toColumnId: COLUMNS.done,
        tabId: TAB,
      })
      expect((await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })).resolution).toBe(
        'Done',
      )

      await undoLastMove()

      expect((await expectInSync()).todo).toEqual(['a', 'b', 'c', 'd', 'e'])
      const restored = await db.ticket.findUniqueOrThrow({ where: { id: ticketId('b') } })
      expect(restored.resolution).toBeNull()
      expect(restored.resolvedAt).toBeNull()
    })
  })

  describe('a status change without a position', () => {
    it('puts the card at the bottom of the new column', async () => {
      await seed({ todo: ['a', 'b', 'c'], doing: ['x', 'y'] })
      await loadBoard()

      // The context menu and the drawer: only the column is known
      await updateTickets({
        projectId: PROJECT_ID,
        updates: [{ ticketId: ticketId('a'), changes: { columnId: COLUMNS.doing } }],
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({ todo: ['b', 'c'], doing: ['x', 'y', 'a'], done: [] })
    })
  })

  describe('reordering in the sprint and backlog tables', () => {
    /** The sprint's rows, top to bottom, as the table shows them. */
    async function sprintRows() {
      const tickets = await db.ticket.findMany({
        where: { projectId: PROJECT_ID, sprintId: SPRINT_ID },
        select: { id: true },
        orderBy: { order: 'asc' },
      })
      return tickets.map((t) => ticketName(t.id))
    }

    function storeSprintRows() {
      return useBoardStore
        .getState()
        .getColumns(PROJECT_ID)
        .flatMap((column) => column.tickets)
        .filter((t) => t.sprintId === SPRINT_ID)
        .sort((a, b) => a.order - b.order)
        .map((t) => ticketName(t.id))
    }

    beforeEach(async () => {
      // One sprint whose tickets sit in all three columns, and backlog tickets
      await seed({
        todo: [
          ['s1', 0, 'sprint'],
          ['k1', 1],
          ['s4', 2, 'sprint'],
        ],
        doing: [
          ['s2', 3, 'sprint'],
          ['k2', 4],
        ],
        done: [
          ['s3', 5, 'sprint'],
          ['s5', 6, 'sprint'],
        ],
      })
      await loadBoard()
    })

    it('a row dragged above a row of another column keeps that place after a reload', async () => {
      expect(await sprintRows()).toEqual(['s1', 's4', 's2', 's3', 's5'])

      // s5 (Done) dragged above s4 (To Do)
      await rankTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('s5'),
        beforeTicketId: ticketId('s4'),
        tabId: TAB,
      })

      expect(await sprintRows()).toEqual(['s1', 's5', 's4', 's2', 's3'])
      expect(storeSprintRows()).toEqual(['s1', 's5', 's4', 's2', 's3'])
      // The columns keep their own tickets, and no position ties in any of them
      expect(await expectInSync()).toEqual({
        todo: ['s1', 'k1', 's4'],
        doing: ['s2', 'k2'],
        done: ['s5', 's3'],
      })
    })

    it('several rows dragged to the bottom of the sprint', async () => {
      await rankTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('s1', 's2'),
        afterTicketId: ticketId('s5'),
        tabId: TAB,
      })

      expect(await sprintRows()).toEqual(['s4', 's3', 's5', 's1', 's2'])
      expect(storeSprintRows()).toEqual(['s4', 's3', 's5', 's1', 's2'])
      await expectInSync()
      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: { ticketIds: ids('s1', 's2'), afterTicketId: ticketId('s5') },
        },
      ])
    })

    it('a board move after a table reorder leaves both views as arranged', async () => {
      await rankTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('s3'),
        beforeTicketId: ticketId('s1'),
        tabId: TAB,
      })
      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('k2'),
        toColumnId: COLUMNS.todo,
        toIndex: 0,
        tabId: TAB,
      })

      expect(await sprintRows()).toEqual(['s3', 's1', 's4', 's2', 's5'])
      expect(await expectInSync()).toEqual({
        todo: ['k2', 's1', 'k1', 's4'],
        doing: ['s2'],
        done: ['s3', 's5'],
      })
    })

    it('rolls the board back when the server refuses', async () => {
      const before = storeBoard()

      const ok = await rankTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('s1'),
        beforeTicketId: 'mpar-gone',
        tabId: TAB,
      })

      expect(ok).toBe(false)
      expect(showToast.error).toHaveBeenCalled()
      expect(storeBoard()).toEqual(before)
      expect(await serverBoard()).toEqual(before)
    })
  })

  describe('send to top and send to bottom of a list (context menu)', () => {
    /** The sprint's tickets and the backlog's, top to bottom, as the tables show them. */
    function storeLists() {
      const tickets = useBoardStore
        .getState()
        .getColumns(PROJECT_ID)
        .flatMap((column) => column.tickets)
        .sort((a, b) => a.order - b.order)
      return {
        sprint: tickets.filter((t) => t.sprintId === SPRINT_ID).map((t) => ticketName(t.id)),
        backlog: tickets.filter((t) => t.sprintId === null).map((t) => ticketName(t.id)),
      }
    }

    async function serverLists() {
      const tickets = await db.ticket.findMany({
        where: { projectId: PROJECT_ID },
        select: { id: true, sprintId: true },
        orderBy: { order: 'asc' },
      })
      return {
        sprint: tickets.filter((t) => t.sprintId === SPRINT_ID).map((t) => ticketName(t.id)),
        backlog: tickets.filter((t) => t.sprintId === null).map((t) => ticketName(t.id)),
      }
    }

    /** What the menu does: one placement per list the selected tickets are in. */
    function send(selected: string[], position: 'top' | 'bottom') {
      const tickets = useBoardStore
        .getState()
        .getColumns(PROJECT_ID)
        .flatMap((column) => column.tickets)
        .sort((a, b) => a.order - b.order)
      const moving = new Set(ids(...selected))
      const placements = [SPRINT_ID, null].flatMap((sprintId) => {
        const list = tickets.filter((t) => t.sprintId === sprintId)
        const inList = new Set(list.filter((t) => moving.has(t.id)).map((t) => t.id))
        return edgePlacement(list, inList, position) ?? []
      })
      return rankTicketGroups({
        projectId: PROJECT_ID,
        placements,
        tabId: TAB,
        options: { undo: true },
      })
    }

    beforeEach(async () => {
      await seed({
        todo: [
          ['s1', 0, 'sprint'],
          ['k1', 1],
          ['s2', 2, 'sprint'],
          ['k2', 3],
        ],
        doing: [
          ['s3', 4, 'sprint'],
          ['k3', 5],
          ['s4', 6, 'sprint'],
        ],
      })
      await loadBoard()
    })

    it('to the top: the first rows of the list, in the order they had, also when the list starts at rank 0', async () => {
      // Three tickets to the top of a list whose first ticket holds rank 0:
      // position numbers below 0 would be needed if they were written directly
      await send(['s4', 's2', 's3'], 'top')

      expect(await serverLists()).toEqual({
        sprint: ['s2', 's3', 's4', 's1'],
        backlog: ['k1', 'k2', 'k3'],
      })
      expect(storeLists()).toEqual(await serverLists())
      await expectInSync()
    })

    it('to the bottom', async () => {
      await send(['s1'], 'bottom')

      expect((await serverLists()).sprint).toEqual(['s2', 's3', 's4', 's1'])
      expect(storeLists()).toEqual(await serverLists())
      // One ticket: its own PATCH, so the own-ticket permission is enough
      expect(requests).toEqual([
        { method: 'PATCH', path: '/tickets/s1', body: { afterTicketId: ticketId('s4') } },
      ])
      await expectInSync()
    })

    it('tickets of two lists go to the top of their own list, in one request', async () => {
      await send(['s4', 'k3'], 'top')

      expect(await serverLists()).toEqual({
        sprint: ['s4', 's1', 's2', 's3'],
        backlog: ['k3', 'k1', 'k2'],
      })
      expect(storeLists()).toEqual(await serverLists())
      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: {
            placements: [
              { ticketIds: ids('s4'), beforeTicketId: ticketId('s1') },
              { ticketIds: ids('k3'), beforeTicketId: ticketId('k1') },
            ],
          },
        },
      ])
      await expectInSync()
    })

    it('undo and redo put the tickets back exactly', async () => {
      const start = await expectInSync()
      const startLists = await serverLists()

      await send(['s4', 's2', 'k3'], 'top')
      const sent = await expectInSync()
      const sentLists = await serverLists()
      expect(sentLists).toEqual({ sprint: ['s2', 's4', 's1', 's3'], backlog: ['k3', 'k1', 'k2'] })
      expect(useUndoStore.getState().undoStack).toHaveLength(1)

      await undoLastMove()
      expect(await expectInSync()).toEqual(start)
      expect(await serverLists()).toEqual(startLists)

      await redoLastMove()
      expect(await expectInSync()).toEqual(sent)
      expect(await serverLists()).toEqual(sentLists)
    })

    it('registers nothing to undo when the tickets are already there', async () => {
      await send(['s1'], 'top')

      expect(useUndoStore.getState().undoStack).toHaveLength(0)
      await expectInSync()
    })
  })

  describe('a board written by older versions', () => {
    it('shows tied cards in the order the repair gives them, and the first move agrees with the server', async () => {
      // Every column numbered from 0 on its own, with ties inside
      await seed({
        todo: [
          ['a', 0],
          ['b', 0],
          ['c', 1],
          ['d', 4],
        ],
        doing: [
          ['x', 0],
          ['y', 1],
          ['z', 1],
        ],
      })
      await loadBoard()
      expect(names(storeBoard().todo)).toEqual(['a', 'b', 'c', 'd'])
      expect(names(storeBoard().doing)).toEqual(['x', 'y', 'z'])

      await moveTickets({
        projectId: PROJECT_ID,
        ticketIds: ids('d'),
        toColumnId: COLUMNS.doing,
        toIndex: 1,
        tabId: TAB,
      })

      expect(await expectInSync()).toEqual({
        todo: ['a', 'b', 'c'],
        doing: ['x', 'd', 'y', 'z'],
        done: [],
      })
    })
  })

  it('a long series of moves never lets the board and the server drift apart', async () => {
    await seed({ todo: ['a', 'b', 'c', 'd'], doing: ['x', 'y'], done: ['p'] })
    await loadBoard()

    const steps: Array<() => Promise<unknown>> = [
      () =>
        moveTickets({
          projectId: PROJECT_ID,
          ticketIds: ids('d', 'a'),
          toColumnId: COLUMNS.doing,
          toIndex: 1,
          tabId: TAB,
        }),
      () =>
        reorderTickets({
          projectId: PROJECT_ID,
          columnId: COLUMNS.doing,
          ticketIds: ids('y'),
          targetIndex: 0,
          tabId: TAB,
        }),
      () => undoLastMove(),
      () =>
        moveTickets({
          projectId: PROJECT_ID,
          ticketIds: ids('p'),
          toColumnId: COLUMNS.todo,
          toIndex: 1,
          tabId: TAB,
        }),
      () =>
        rankTickets({
          projectId: PROJECT_ID,
          ticketIds: ids('x', 'b'),
          beforeTicketId: ticketId('p'),
          tabId: TAB,
        }),
      () =>
        moveTickets({
          projectId: PROJECT_ID,
          ticketIds: ids('c', 'x', 'y'),
          toColumnId: COLUMNS.done,
          tabId: TAB,
        }),
      () => undoLastMove(),
      () => redoLastMove(),
      () =>
        reorderTickets({
          projectId: PROJECT_ID,
          columnId: COLUMNS.done,
          ticketIds: ids('y', 'c'),
          targetIndex: 0,
          tabId: TAB,
        }),
    ]

    for (const step of steps) {
      await step()
      await expectInSync()
    }
  })
})
