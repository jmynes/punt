/**
 * Undo and redo act on the board as it is NOW, the way the server does.
 *
 * Between an action and its undo other things happen: somebody else moves,
 * creates, deletes or edits tickets (their changes arrive through the event
 * stream and a refetch), or the same user carries on working. Undo must take
 * back what the action did and nothing else:
 *
 *   - undo of a field edit sends the fields that edit changed, never the whole
 *     ticket: the ticket keeps its place and everything changed since;
 *   - undo of a move puts the moved tickets back next to the tickets they sat
 *     by, on the current board: tickets created since stay, tickets deleted
 *     since do not come back, tickets moved since stay where they were put.
 *
 * Like `ticket-move-parity.db.test.ts`, every case runs the real actions
 * against the real route handlers and the test database (only the session and
 * `apiFetch` are replaced) and then compares the store with the database:
 * the same tickets, in the same columns and order, with the same fields.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const PROJECT_ID = 'undo-parity-test-project'
const PROJECT_KEY = 'UPAR'
const USER_ID = 'undo-parity-test-user'
const SPRINT_ID = 'undo-parity-test-sprint'
const ROLE_ID = 'undo-parity-test-role'
const COLUMNS = { todo: 'upar-col-todo', doing: 'upar-col-doing', done: 'upar-col-done' }
type ColumnName = keyof typeof COLUMNS
const TAB = 'tab-undo-parity'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'undo-parity-test-user', name: 'Tester' }),
  requireProjectByKey: vi.fn().mockResolvedValue('undo-parity-test-project'),
  requirePermission: vi.fn().mockResolvedValue(true),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(true),
}))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'tab-undo-parity' }))

import {
  DELETE as DELETE_ONE,
  PATCH as PATCH_ONE,
} from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import {
  POST as CREATE,
  GET as LIST,
  PATCH as PATCH_MANY,
} from '@/app/api/projects/[projectId]/tickets/route'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { restoreTicketPlaces } from '../column-restore'
import { sendTicketsToColumnEdge, sendTicketsToSectionEdge } from '../send-to-edge'
import { moveTickets, reorderTickets, updateTickets } from '../ticket-actions'
import { recordTicketEdit, restoreTicketEdits } from '../ticket-edits'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/** Ids of tickets created through the API during a test, by the name given. */
let createdIds = new Map<string, string>()

const ticketId = (name: string) => createdIds.get(name) ?? `upar-${name}`
const ticketName = (id: string) =>
  [...createdIds].find(([, created]) => created === id)?.[0] ?? id.replace(/^upar-/, '')
const ids = (...names: string[]) => names.map(ticketId)

/** Every request the actions under test made (not the other tab's). */
let requests: Array<{ method: string; path: string; body: Record<string, unknown> }> = []

/** A request answered by the route handlers instead of the network. */
async function callRoute(url: string, init: RequestInit = {}, record = true): Promise<Response> {
  const method = init.method ?? 'GET'
  const path = url.replace(/^\/api\/projects\/[^/]+/, '')
  const request = new Request(`http://localhost${url}`, init)
  if (record) {
    requests.push({
      method,
      path: path.replace(/upar-/g, ''),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
    })
  }

  const project = { projectId: PROJECT_KEY }
  if (path === '/tickets') {
    if (method === 'GET') return LIST(request, { params: Promise.resolve(project) })
    if (method === 'PATCH') return PATCH_MANY(request, { params: Promise.resolve(project) })
    if (method === 'POST') return CREATE(request, { params: Promise.resolve(project) })
  }
  const single = path.match(/^\/tickets\/([^/]+)$/)
  if (single) {
    const params = Promise.resolve({ ...project, ticketId: single[1] })
    if (method === 'PATCH') return PATCH_ONE(request, { params })
    if (method === 'DELETE') return DELETE_ONE(request, { params })
  }
  throw new Error(`Unexpected request: ${method} ${url}`)
}

/** Fetch the tickets and sync the store: what an event from another tab leads to. */
async function refetch() {
  const response = await callRoute(`/api/projects/${PROJECT_ID}/tickets`, {}, false)
  const tickets = (await response.json()) as TicketWithRelations[]
  useBoardStore.getState().syncTicketsFromAPI(PROJECT_ID, tickets)
}

/**
 * Somebody else, in another tab: their requests go straight to the handlers
 * and reach this tab's store through a refetch.
 */
const otherTab = {
  async request(method: string, path: string, body?: Record<string, unknown>) {
    const response = await callRoute(
      `/api/projects/${PROJECT_ID}${path}`,
      {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'another-tab' },
        ...(body && { body: JSON.stringify(body) }),
      },
      false,
    )
    expect(response.status).toBeLessThan(300)
    return response
  },
  /** Edit fields of a ticket, or move it (`columnId`, `beforeTicketId`, `afterTicketId`). */
  async patch(name: string, body: Record<string, unknown>) {
    await this.request('PATCH', `/tickets/${ticketId(name)}`, body)
    await refetch()
  },
  async create(name: string, column: ColumnName) {
    const response = await this.request('POST', '/tickets', {
      title: name,
      columnId: COLUMNS[column],
    })
    createdIds.set(name, ((await response.json()) as { id: string }).id)
    await refetch()
  },
  async remove(...names: string[]) {
    for (const name of names) await this.request('DELETE', `/tickets/${ticketId(name)}`)
    await refetch()
  },
}

let nextNumber = 1

/** Create tickets, ranked in the order listed through the whole project. */
async function seed(layout: Partial<Record<ColumnName, string[]>>) {
  const data = []
  for (const [column, tickets] of Object.entries(layout) as Array<[ColumnName, string[]]>) {
    for (const name of tickets) {
      data.push({
        id: ticketId(name),
        title: name,
        number: nextNumber++,
        order: data.length,
        projectId: PROJECT_ID,
        columnId: COLUMNS[column],
        creatorId: USER_ID,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, data.length)),
      })
    }
  }
  await db.ticket.createMany({ data })
}

/** Load the board into the store the way the app does: from GET /tickets. */
async function loadBoard() {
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
  await refetch()
  requests = []
}

/** What the comparison looks at: where a ticket is, and the fields a user edits. */
interface TicketState {
  name: string
  order: number
  title: string
  priority: string
  storyPoints: number | null
  sprintId: string | null
  resolution: string | null
  resolved: boolean
}
type Board = Record<ColumnName, TicketState[]>

function columnNameOf(columnId: string): ColumnName {
  const name = (Object.keys(COLUMNS) as ColumnName[]).find((key) => COLUMNS[key] === columnId)
  if (!name) throw new Error(`Unknown column ${columnId}`)
  return name
}

function stateOf(ticket: {
  id: string
  order: number
  title: string
  priority: string
  storyPoints: number | null
  sprintId: string | null
  resolution: string | null
  resolvedAt: Date | string | null
}): TicketState {
  return {
    name: ticketName(ticket.id),
    order: ticket.order,
    title: ticket.title,
    priority: ticket.priority,
    storyPoints: ticket.storyPoints,
    sprintId: ticket.sprintId,
    resolution: ticket.resolution,
    resolved: ticket.resolvedAt !== null,
  }
}

/** The board as the store shows it. */
function storeBoard(): Board {
  const board: Board = { todo: [], doing: [], done: [] }
  for (const column of useBoardStore.getState().getColumns(PROJECT_ID)) {
    board[columnNameOf(column.id)] = column.tickets.map(stateOf)
  }
  return board
}

/** The board as the database holds it, sorted the way a reload shows it. */
async function serverBoard(): Promise<Board> {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID },
    orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
  })
  const board: Board = { todo: [], doing: [], done: [] }
  for (const ticket of tickets) board[columnNameOf(ticket.columnId)].push(stateOf(ticket))
  return board
}

/**
 * The store and the database hold the same tickets, in the same columns and
 * order, with the same positions and fields; no two tickets share a rank; no
 * action reported an error. Returns each column's tickets, top to bottom.
 */
async function expectInSync(): Promise<Record<ColumnName, string[]>> {
  const server = await serverBoard()
  expect(storeBoard()).toEqual(server)

  const ranks = Object.values(server)
    .flat()
    .map((ticket) => ticket.order)
  expect(new Set(ranks).size).toBe(ranks.length)

  expect(showToast.error).not.toHaveBeenCalled()
  return {
    todo: server.todo.map((t) => t.name),
    doing: server.doing.map((t) => t.name),
    done: server.done.map((t) => t.name),
  }
}

/** Put tickets in the sprint (the rest stay in the backlog), as the server has them. */
async function inSprint(...names: string[]) {
  await db.ticket.updateMany({
    where: { id: { in: ids(...names) } },
    data: { sprintId: SPRINT_ID },
  })
  await refetch()
}

/** A list (the sprint's rows, or the backlog's) top to bottom, as the database ranks it. */
async function serverList(sprintId: string | null): Promise<string[]> {
  const tickets = await db.ticket.findMany({
    where: { projectId: PROJECT_ID, sprintId },
    orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
  })
  return tickets.map((t) => ticketName(t.id))
}

async function serverTicket(name: string) {
  return db.ticket.findUniqueOrThrow({ where: { id: ticketId(name) } })
}

function storeTicket(name: string) {
  const ticket = useBoardStore
    .getState()
    .getColumns(PROJECT_ID)
    .flatMap((column) => column.tickets)
    .find((t) => t.id === ticketId(name))
  if (!ticket) throw new Error(`${name} is not on the board`)
  return ticket
}

/** Ctrl+Z, as keyboard-shortcuts.tsx carries it out for a move or an edit. */
async function undo() {
  const entry = useUndoStore.getState().popUndo()
  if (!entry) throw new Error('nothing to undo')
  useUndoStore.getState().pushRedo(entry)
  if (entry.action.type === 'move') {
    if (!entry.action.originalColumns) throw new Error('expected a column snapshot')
    await restoreTicketPlaces(
      PROJECT_ID,
      entry.action.originalColumns,
      entry.action.moves,
    ).persist()
  } else if (entry.action.type === 'update') {
    await restoreTicketEdits(
      PROJECT_ID,
      entry.action.tickets,
      'undo',
      entry.action.placesBefore,
    ).persist()
  } else {
    throw new Error(`unexpected entry ${entry.action.type}`)
  }
}

/** Ctrl+Y, as keyboard-shortcuts.tsx carries it out for a move or an edit. */
async function redo() {
  const entry = useUndoStore.getState().popRedo()
  if (!entry) throw new Error('nothing to redo')
  if (entry.action.type === 'move') {
    const { afterColumns, moves, fromColumnName, toColumnName } = entry.action
    if (!afterColumns) throw new Error('expected a column snapshot')
    const restore = restoreTicketPlaces(PROJECT_ID, afterColumns, moves)
    useUndoStore
      .getState()
      .pushMove(
        PROJECT_ID,
        moves,
        fromColumnName,
        toColumnName,
        restore.boardBefore,
        afterColumns,
        true,
      )
    await restore.persist()
  } else if (entry.action.type === 'update') {
    const restore = restoreTicketEdits(PROJECT_ID, entry.action.tickets, 'redo')
    useUndoStore.getState().pushUpdate(PROJECT_ID, entry.action.tickets, true, restore.placesBefore)
    await restore.persist()
  } else {
    throw new Error(`unexpected entry ${entry.action.type}`)
  }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: USER_ID } })
}

describe('undo and redo on a board that changed in the meantime', () => {
  beforeEach(async () => {
    await cleanup()
    vi.clearAllMocks()
    vi.mocked(apiFetch).mockImplementation((input, init) => callRoute(String(input), init))
    nextNumber = 1
    requests = []
    createdIds = new Map()
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    await db.user.create({
      data: { id: USER_ID, username: 'undo-parity-tester', name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Undo parity',
        key: PROJECT_KEY,
        columns: {
          create: [
            { id: COLUMNS.todo, name: 'To Do', order: 0 },
            { id: COLUMNS.doing, name: 'In Progress', order: 1 },
            { id: COLUMNS.done, name: 'Done', order: 2 },
          ],
        },
        sprints: { create: { id: SPRINT_ID, name: 'Sprint 1', number: 1, status: 'active' } },
        roles: { create: { id: ROLE_ID, name: 'Owner' } },
      },
    })
    // The tickets' reporter is a member, as in a real project
    await db.projectMember.create({
      data: { userId: USER_ID, projectId: PROJECT_ID, roleId: ROLE_ID },
    })
    await seed({ todo: ['a', 'b', 'c', 'd', 'e'], doing: ['x', 'y', 'z'] })
    await loadBoard()
  })

  afterEach(cleanup)

  const edit = (changes: Record<string, Partial<TicketWithRelations>>) =>
    updateTickets({
      projectId: PROJECT_ID,
      updates: Object.entries(changes).map(([name, fields]) => ({
        ticketId: ticketId(name),
        changes: fields,
      })),
      tabId: TAB,
    })

  const move = (names: string[], column: ColumnName, toIndex?: number) =>
    moveTickets({
      projectId: PROJECT_ID,
      ticketIds: ids(...names),
      toColumnId: COLUMNS[column],
      toIndex,
      tabId: TAB,
    })

  describe('undo of a field edit (PUNT-462 #1)', () => {
    it('leaves the ticket where it is when other tickets moved in the meantime', async () => {
      await edit({ b: { title: 'b edited' } })
      await expectInSync()

      // Somebody else drags two other cards: b's rank changes from 1 to 3
      await otherTab.patch('d', { beforeTicketId: ticketId('a') })
      await otherTab.patch('c', { beforeTicketId: ticketId('d') })
      expect((await expectInSync()).todo).toEqual(['c', 'd', 'a', 'b', 'e'])
      requests = []

      await undo()

      expect((await expectInSync()).todo).toEqual(['c', 'd', 'a', 'b', 'e'])
      expect((await serverTicket('b')).title).toBe('b')
      // Only the field the edit changed, with its previous value
      expect(requests).toEqual([{ method: 'PATCH', path: '/tickets/b', body: { title: 'b' } }])
    })

    it('does not overwrite what somebody else changed on the ticket in the meantime', async () => {
      await edit({ b: { priority: 'high' } })

      await otherTab.patch('b', {
        title: 'renamed by someone else',
        storyPoints: 8,
        sprintId: SPRINT_ID,
        columnId: COLUMNS.doing,
      })
      await expectInSync()

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e'],
        doing: ['x', 'y', 'z', 'b'],
        done: [],
      })
      expect(await serverTicket('b')).toMatchObject({
        priority: 'medium',
        title: 'renamed by someone else',
        storyPoints: 8,
        sprintId: SPRINT_ID,
        columnId: COLUMNS.doing,
      })
    })

    it('of a bulk edit sends each ticket only the field that was changed', async () => {
      await edit({
        a: { priority: 'highest' },
        c: { priority: 'highest' },
        e: { priority: 'highest' },
      })
      await otherTab.patch('e', { beforeTicketId: ticketId('a') })
      await otherTab.create('n', 'todo')
      requests = []

      await undo()

      expect((await expectInSync()).todo).toEqual(['e', 'a', 'b', 'c', 'd', 'n'])
      expect(requests).toEqual(
        ['a', 'c', 'e'].map((name) => ({
          method: 'PATCH',
          path: `/tickets/${name}`,
          body: { priority: 'medium' },
        })),
      )
    })

    it('redo sends only the changed field as well', async () => {
      await edit({ b: { title: 'b edited', storyPoints: 3 } })
      await undo()
      await otherTab.patch('b', { afterTicketId: ticketId('e'), priority: 'low' })
      requests = []

      await redo()

      expect((await expectInSync()).todo).toEqual(['a', 'c', 'd', 'e', 'b'])
      expect(await serverTicket('b')).toMatchObject({
        title: 'b edited',
        storyPoints: 3,
        priority: 'low',
      })
      expect(requests).toEqual([
        { method: 'PATCH', path: '/tickets/b', body: { title: 'b edited', storyPoints: 3 } },
      ])

      // And the redone edit can be taken back again
      await undo()
      expect((await expectInSync()).todo).toEqual(['a', 'c', 'd', 'e', 'b'])
      expect(await serverTicket('b')).toMatchObject({ title: 'b', storyPoints: null })
    })

    it('of a drawer edit sends the edited fields, not the snapshot the entry holds', async () => {
      // The drawer saves through its own mutation and records the edit itself
      const before = { ...storeTicket('b') }
      const changes = { title: 'from the drawer', storyPoints: 5, updatedAt: new Date() }
      recordTicketEdit(PROJECT_ID, before, changes)
      await otherTab.patch('b', changes)

      await otherTab.patch('a', { afterTicketId: ticketId('e') })
      await otherTab.patch('b', { priority: 'critical' })
      requests = []

      await undo()

      expect((await expectInSync()).todo).toEqual(['b', 'c', 'd', 'e', 'a'])
      expect(await serverTicket('b')).toMatchObject({
        title: 'b',
        storyPoints: null,
        priority: 'critical',
      })
      expect(requests).toEqual([
        { method: 'PATCH', path: '/tickets/b', body: { title: 'b', storyPoints: null } },
      ])
    })

    it('of a status change returns the ticket to the place it had', async () => {
      const start = await expectInSync()
      await edit({ c: { columnId: COLUMNS.doing } })
      expect((await expectInSync()).doing).toEqual(['x', 'y', 'z', 'c'])

      await undo()

      expect(await expectInSync()).toEqual(start)
      // Named by its neighbour: no position number is sent
      expect(requests.at(-1)).toEqual({
        method: 'PATCH',
        path: '/tickets/c',
        body: { columnId: COLUMNS.todo, afterTicketId: ticketId('b') },
      })

      await redo()
      expect((await expectInSync()).doing).toEqual(['x', 'y', 'z', 'c'])
    })

    it('of a status change finds the place again after tickets were created and deleted', async () => {
      await edit({ a: { columnId: COLUMNS.doing } })
      await otherTab.remove('b')
      await otherTab.create('n', 'todo')

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e', 'n'],
        doing: ['x', 'y', 'z'],
        done: [],
      })
    })

    it('of a resolution that moved the ticket to Done clears it and brings the ticket back', async () => {
      const start = await expectInSync()
      await edit({ c: { resolution: "Won't Do" } })
      expect((await expectInSync()).done).toEqual(['c'])
      expect((await serverTicket('c')).resolvedAt).not.toBeNull()

      await undo()

      expect(await expectInSync()).toEqual(start)
      expect(await serverTicket('c')).toMatchObject({ resolution: null, resolvedAt: null })

      await redo()
      expect((await expectInSync()).done).toEqual(['c'])
      expect((await serverTicket('c')).resolution).toBe("Won't Do")
    })

    it('of a ticket that was deleted in the meantime does nothing', async () => {
      await edit({ b: { title: 'b edited' } })
      await otherTab.remove('b')
      requests = []

      await undo()

      expect((await expectInSync()).todo).toEqual(['a', 'c', 'd', 'e'])
      expect(requests).toEqual([])
    })
  })

  describe('undo of a move (PUNT-462 #2)', () => {
    it('keeps a ticket that was created in the meantime', async () => {
      await move(['c'], 'doing', 1)
      expect((await expectInSync()).doing).toEqual(['x', 'c', 'y', 'z'])

      await otherTab.create('n', 'todo')

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'b', 'c', 'd', 'e', 'n'],
        doing: ['x', 'y', 'z'],
        done: [],
      })
    })

    it('does not bring back tickets that were deleted in the meantime', async () => {
      await move(['c'], 'doing', 1)

      // b was the card c sat below; y sat next to it after the move
      await otherTab.remove('b', 'y')

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e'],
        doing: ['x', 'z'],
        done: [],
      })
    })

    it('does nothing for a moved ticket that was itself deleted in the meantime', async () => {
      await move(['c'], 'doing', 1)
      await otherTab.remove('c')
      requests = []

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'b', 'd', 'e'],
        doing: ['x', 'y', 'z'],
        done: [],
      })
      expect(requests).toEqual([])
    })

    it('leaves the tickets somebody else moved where they were put', async () => {
      await move(['c'], 'doing', 1)

      await otherTab.patch('a', { columnId: COLUMNS.done })
      await otherTab.patch('e', { beforeTicketId: ticketId('b') })
      expect(await expectInSync()).toEqual({
        todo: ['e', 'b', 'd'],
        doing: ['x', 'c', 'y', 'z'],
        done: ['a'],
      })

      await undo()

      // c is back below b, the card it sat below; a and e stay where they are
      expect(await expectInSync()).toEqual({
        todo: ['e', 'b', 'c', 'd'],
        doing: ['x', 'y', 'z'],
        done: ['a'],
      })
    })

    it('keeps the edits made in the meantime, to the moved ticket and to others', async () => {
      await move(['c'], 'doing', 1)

      await otherTab.patch('c', { title: 'c renamed', priority: 'high' })
      await otherTab.patch('d', { title: 'd renamed', sprintId: SPRINT_ID })

      await undo()

      expect((await expectInSync()).todo).toEqual(['a', 'b', 'c', 'd', 'e'])
      expect(storeTicket('c').title).toBe('c renamed')
      expect(storeTicket('d').sprintId).toBe(SPRINT_ID)
    })

    it('of a reorder leaves alone a resolution that was changed in the meantime', async () => {
      await move(['a'], 'done')
      await move(['b'], 'done')
      await reorderTickets({
        projectId: PROJECT_ID,
        columnId: COLUMNS.done,
        ticketIds: ids('b'),
        targetIndex: 0,
        tabId: TAB,
      })
      expect((await expectInSync()).done).toEqual(['b', 'a'])

      await otherTab.patch('b', { resolution: 'Duplicate' })

      await undo()

      // Back below a; the move did not touch the resolution, so undo does not
      expect((await expectInSync()).done).toEqual(['a', 'b'])
      expect((await serverTicket('b')).resolution).toBe('Duplicate')
    })

    it('of several cards puts each back by its own neighbour', async () => {
      await move(['e', 'a', 'c'], 'doing', 2)
      expect((await expectInSync()).doing).toEqual(['x', 'y', 'a', 'c', 'e', 'z'])

      await otherTab.create('n', 'todo')
      await otherTab.remove('y')
      await otherTab.patch('b', { columnId: COLUMNS.done })

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e', 'n'],
        doing: ['x', 'z'],
        done: ['b'],
      })
    })

    it('redo applies the move to the board as it is then, and can be undone again', async () => {
      await move(['c'], 'doing', 1)
      await undo()

      // x is the card c sat below after the move
      await otherTab.create('n', 'doing')
      await otherTab.remove('x')

      await redo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'b', 'd', 'e'],
        doing: ['c', 'y', 'z', 'n'],
        done: [],
      })

      await otherTab.create('m', 'todo')
      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['a', 'b', 'c', 'd', 'e', 'm'],
        doing: ['y', 'z', 'n'],
        done: [],
      })
    })

    it('with nothing changed in the meantime restores the board exactly', async () => {
      const start = await expectInSync()
      await move(['e', 'a', 'c'], 'doing', 2)
      const moved = await expectInSync()

      await undo()
      expect(await expectInSync()).toEqual(start)
      await redo()
      expect(await expectInSync()).toEqual(moved)
      await undo()
      expect(await expectInSync()).toEqual(start)
    })
  })

  describe('dragging a selection that spans columns (PUNT-462 #4)', () => {
    it('into a column that holds some of the selected cards lands them all at the drop position', async () => {
      // b from To Do, y and z from In Progress, dropped above x
      await move(['z', 'b', 'y'], 'doing', 0)

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e'],
        doing: ['b', 'y', 'z', 'x'],
        done: [],
      })
      // One request, the cards in the order the board showed them
      expect(requests).toEqual([
        {
          method: 'PATCH',
          path: '/tickets',
          body: {
            ticketIds: ids('b', 'y', 'z'),
            toColumnId: COLUMNS.doing,
            beforeTicketId: ticketId('x'),
          },
        },
      ])
    })

    it('below the cards that were not selected', async () => {
      await move(['x', 'e', 'a'], 'doing', 2)

      expect(await expectInSync()).toEqual({
        todo: ['b', 'c', 'd'],
        doing: ['y', 'z', 'a', 'e', 'x'],
        done: [],
      })
    })

    it('undo and redo put every card back where it was', async () => {
      const start = await expectInSync()
      await move(['z', 'b', 'y'], 'doing', 0)
      const moved = await expectInSync()

      await undo()
      expect(await expectInSync()).toEqual(start)
      await redo()
      expect(await expectInSync()).toEqual(moved)
    })

    it('undo after tickets were created and deleted in the meantime', async () => {
      await move(['z', 'b', 'y'], 'doing', 0)
      await otherTab.create('n', 'doing')
      await otherTab.remove('a')

      await undo()

      expect(await expectInSync()).toEqual({
        todo: ['b', 'c', 'd', 'e'],
        doing: ['x', 'y', 'z', 'n'],
        done: [],
      })
    })

    it('a status change without a position leaves the cards already in the column in place', async () => {
      // The context menu's "send to column": only the column is known
      await move(['b', 'y'], 'doing')

      expect(await expectInSync()).toEqual({
        todo: ['a', 'c', 'd', 'e'],
        doing: ['x', 'y', 'z', 'b'],
        done: [],
      })
    })
  })

  /**
   * The context menu's Move > Top / Bottom. On the board the heading names a
   * column and the cards go to the top of that column; in the sprint and
   * backlog tables it names a section and the rows go to the top of that
   * section. Either way the server gets the same placement as the store.
   */
  describe('Move > Top / Bottom (PUNT-462 #7 and #3)', () => {
    const toColumnEdge = (names: string[], position: 'top' | 'bottom') =>
      sendTicketsToColumnEdge({
        projectId: PROJECT_ID,
        ticketIds: ids(...names),
        position,
        tabId: TAB,
      })

    const toSectionEdge = (
      names: string[],
      targetSprintId: string | null,
      position: 'top' | 'bottom',
    ) =>
      sendTicketsToSectionEdge({
        projectId: PROJECT_ID,
        ticketIds: ids(...names),
        targetSprintId,
        targetSprintName: targetSprintId ? 'Sprint 1' : 'Backlog',
        position,
        tabId: TAB,
      })

    describe('on the board', () => {
      beforeEach(async () => {
        // The board shows one sprint: every card is in it
        await inSprint('a', 'b', 'c', 'd', 'e', 'x', 'y', 'z')
        requests = []
      })

      it('Top puts the card at the top of its column, not of the whole sprint', async () => {
        await toColumnEdge(['y'], 'top')

        expect((await expectInSync()).doing).toEqual(['y', 'x', 'z'])
        // In the sprint's list it passed x only: the cards of other columns stay above
        expect(await serverList(SPRINT_ID)).toEqual(['a', 'b', 'c', 'd', 'e', 'y', 'x', 'z'])
        expect(requests).toEqual([
          { method: 'PATCH', path: '/tickets/y', body: { beforeTicketId: ticketId('x') } },
        ])
      })

      it('Bottom puts the card at the bottom of its column, not of the whole sprint', async () => {
        await toColumnEdge(['b'], 'bottom')

        expect((await expectInSync()).todo).toEqual(['a', 'c', 'd', 'e', 'b'])
        expect(await serverList(SPRINT_ID)).toEqual(['a', 'c', 'd', 'e', 'b', 'x', 'y', 'z'])
      })

      it('sends each selected card to the top of its own column', async () => {
        await toColumnEdge(['z', 'c'], 'top')

        expect(await expectInSync()).toEqual({
          todo: ['c', 'a', 'b', 'd', 'e'],
          doing: ['z', 'x', 'y'],
          done: [],
        })
        expect(await serverList(SPRINT_ID)).toEqual(['c', 'a', 'b', 'd', 'e', 'z', 'x', 'y'])
      })

      it('counts the cards of the column that the board shows: the ones of the same sprint', async () => {
        // a is in the backlog: the board does not show it
        await db.ticket.update({ where: { id: ticketId('a') }, data: { sprintId: null } })
        await refetch()

        await toColumnEdge(['d'], 'top')

        // d went above b, the first card the board shows in the column
        expect((await expectInSync()).todo).toEqual(['a', 'd', 'b', 'c', 'e'])
      })

      it('sends nothing when the card is at the top already', async () => {
        await toColumnEdge(['x'], 'top')

        expect(requests).toEqual([])
        expect((await expectInSync()).doing).toEqual(['x', 'y', 'z'])
      })

      it('undo and redo, with a ticket created in the meantime', async () => {
        await toColumnEdge(['z', 'c'], 'top')
        const sent = await expectInSync()
        await otherTab.create('n', 'doing')

        await undo()
        expect(await expectInSync()).toEqual({
          todo: ['a', 'b', 'c', 'd', 'e'],
          doing: ['x', 'y', 'z', 'n'],
          done: [],
        })

        await redo()
        expect(await expectInSync()).toEqual({ ...sent, doing: ['z', 'x', 'y', 'n'] })
      })
    })

    describe('in the sprint and backlog tables', () => {
      it('Top of the backlog is saved on the server, not kept in this browser', async () => {
        // Every ticket is in the backlog
        await toSectionEdge(['d'], null, 'top')

        expect(await serverList(null)).toEqual(['d', 'a', 'b', 'c', 'e', 'x', 'y', 'z'])
        expect((await expectInSync()).todo).toEqual(['d', 'a', 'b', 'c', 'e'])
        expect(requests).toEqual([
          { method: 'PATCH', path: '/tickets/d', body: { beforeTicketId: ticketId('a') } },
        ])
      })

      it('Bottom of the backlog, and undo puts the row back', async () => {
        await toSectionEdge(['b'], null, 'bottom')
        expect(await serverList(null)).toEqual(['a', 'c', 'd', 'e', 'x', 'y', 'z', 'b'])

        await undo()

        expect(await serverList(null)).toEqual(['a', 'b', 'c', 'd', 'e', 'x', 'y', 'z'])
        await expectInSync()
      })

      it('sends every selected row to the section named, also the ones from elsewhere', async () => {
        await inSprint('a', 'b', 'x')
        requests = []

        // b is in the sprint, d in the backlog: "Top" under the sprint's heading
        await toSectionEdge(['d', 'b'], SPRINT_ID, 'top')

        expect(await serverList(SPRINT_ID)).toEqual(['b', 'd', 'a', 'x'])
        expect(await serverList(null)).toEqual(['c', 'e', 'y', 'z'])
        expect(storeTicket('d').sprintId).toBe(SPRINT_ID)
        await expectInSync()
      })

      it('sends rows of the sprint to the bottom of the backlog', async () => {
        await inSprint('a', 'b', 'x')
        requests = []

        await toSectionEdge(['a'], null, 'bottom')

        expect(await serverList(null)).toEqual(['c', 'd', 'e', 'y', 'z', 'a'])
        expect(await serverList(SPRINT_ID)).toEqual(['b', 'x'])
        await expectInSync()
      })

      it('within the sprint ranks the rows against the sprint only', async () => {
        await inSprint('b', 'd', 'y')
        requests = []

        await toSectionEdge(['y'], SPRINT_ID, 'top')

        expect(await serverList(SPRINT_ID)).toEqual(['y', 'b', 'd'])
        // The backlog keeps its order
        expect(await serverList(null)).toEqual(['a', 'c', 'e', 'x', 'z'])
        await expectInSync()
      })
    })
  })
})
