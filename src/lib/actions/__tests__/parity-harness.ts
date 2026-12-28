/**
 * What the store-equals-server tests share: a project in the test database,
 * the real route handlers behind `apiFetch`, another session, and the
 * comparison of the board store with the database.
 *
 * The test file mocks `@/lib/auth-helpers`, `@/lib/base-path`, `@/lib/demo`,
 * `@/lib/toast`, `@/lib/undo-toast` and `@/hooks/use-realtime` (mocks are
 * per file), then points `apiFetch` at `callRoute`.
 */

import { expect } from 'vitest'
import {
  DELETE as DELETE_ONE,
  PATCH as PATCH_ONE,
} from '@/app/api/projects/[projectId]/tickets/[ticketId]/route'
import {
  POST as CREATE,
  GET as LIST,
  PATCH as PATCH_MANY,
} from '@/app/api/projects/[projectId]/tickets/route'
import { db } from '@/lib/db'
import { compareTicketRank } from '@/lib/ticket-order'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

export type ColumnName = 'todo' | 'doing' | 'done'

export interface RecordedRequest {
  method: string
  path: string
  body: Record<string, unknown>
}

/** What the comparison looks at: where a ticket is, and the fields a user edits. */
interface TicketState {
  name: string
  order: number
  priority: string
  storyPoints: number | null
  sprintId: string | null
  resolution: string | null
  resolvedAt: number | null
}
type Board = Record<ColumnName, TicketState[]>

const time = (value: Date | string | null | undefined) =>
  value == null ? null : new Date(value).getTime()

export function parityHarness(config: { prefix: string; projectKey: string }) {
  const { prefix, projectKey } = config
  const PROJECT_ID = `${prefix}-project`
  const USER_ID = `${prefix}-user`
  const ROLE_ID = `${prefix}-role`
  const SPRINT_1 = `${prefix}-sprint-1`
  const SPRINT_2 = `${prefix}-sprint-2`
  const COLUMNS: Record<ColumnName, string> = {
    todo: `${prefix}-col-todo`,
    doing: `${prefix}-col-doing`,
    done: `${prefix}-col-done`,
  }

  let createdIds = new Map<string, string>()
  let requests: RecordedRequest[] = []
  let answers: Array<Record<string, unknown>> = []
  let nextNumber = 1
  let refuse: ((request: RecordedRequest) => boolean) | null = null
  let refuseStatus = 500
  let whileInFlight: ((request: RecordedRequest) => Promise<void> | void) | null = null

  const ticketId = (name: string) => createdIds.get(name) ?? `${prefix}-${name}`
  const ticketName = (id: string) =>
    [...createdIds].find(([, created]) => created === id)?.[0] ?? id.replace(`${prefix}-`, '')
  const ids = (...names: string[]) => names.map(ticketId)

  /** A request answered by the route handlers instead of the network. */
  async function callRoute(url: string, init: RequestInit = {}, record = true): Promise<Response> {
    const method = init.method ?? 'GET'
    const path = url.replace(/^\/api\/projects\/[^/]+/, '')
    const request = new Request(`http://localhost${url}`, init)
    const recorded = {
      method,
      path: path.replaceAll(`${prefix}-`, ''),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : {},
    }
    if (record) {
      requests.push(recorded)
      // What happens elsewhere while this request is on its way
      await whileInFlight?.(recorded)
      // The server is down, or says no
      if (refuse?.(recorded)) {
        return Response.json({ error: 'Server said no' }, { status: refuseStatus })
      }
    }

    const response = await route(method, path, request, url)
    if (record) {
      answers.push(
        (await response
          .clone()
          .json()
          .catch(() => ({}))) as Record<string, unknown>,
      )
    }
    return response
  }

  function route(method: string, path: string, request: Request, url: string): Promise<Response> {
    const project = { projectId: projectKey }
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
   * Somebody else, in another session. `unseen` requests reach the server
   * only: this tab does not hear of them (its event stream is down) until it
   * refetches. The others arrive at once, as through the event stream.
   */
  async function otherRequest(method: string, path: string, body?: Record<string, unknown>) {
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
  }
  const otherTab = {
    /** Edit fields of a ticket, or move it (`columnId`, `beforeTicketId`, `afterTicketId`). */
    async patch(name: string, body: Record<string, unknown>) {
      await otherRequest('PATCH', `/tickets/${ticketId(name)}`, body)
      await refetch()
    },
    /** The same, without this tab hearing of it */
    async patchUnseen(name: string, body: Record<string, unknown>) {
      await otherRequest('PATCH', `/tickets/${ticketId(name)}`, body)
    },
    async create(name: string, column: ColumnName, fields: Record<string, unknown> = {}) {
      const response = await otherRequest('POST', '/tickets', {
        title: name,
        columnId: COLUMNS[column],
        ...fields,
      })
      createdIds.set(name, ((await response.json()) as { id: string }).id)
      await refetch()
    },
    async remove(...names: string[]) {
      for (const name of names) await otherRequest('DELETE', `/tickets/${ticketId(name)}`)
      await refetch()
    },
  }

  async function cleanup() {
    await db.project.deleteMany({ where: { id: PROJECT_ID } })
    await db.user.deleteMany({ where: { id: USER_ID } })
  }

  /** A fresh project: three columns, two sprints, one member. Resets the stores. */
  async function setup() {
    await cleanup()
    nextNumber = 1
    requests = []
    answers = []
    refuse = null
    refuseStatus = 500
    whileInFlight = null
    createdIds = new Map()
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    await db.user.create({
      data: { id: USER_ID, username: `${prefix}-tester`, name: 'Tester', passwordHash: 'x' },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: `Parity ${projectKey}`,
        key: projectKey,
        columns: {
          create: [
            { id: COLUMNS.todo, name: 'To Do', order: 0 },
            { id: COLUMNS.doing, name: 'In Progress', order: 1 },
            { id: COLUMNS.done, name: 'Done', order: 2 },
          ],
        },
        sprints: {
          create: [
            { id: SPRINT_1, name: 'Sprint 1', number: 1, status: 'active' },
            { id: SPRINT_2, name: 'Sprint 2', number: 2, status: 'planning' },
          ],
        },
        roles: { create: { id: ROLE_ID, name: 'Owner' } },
      },
    })
    await db.projectMember.create({
      data: { userId: USER_ID, projectId: PROJECT_ID, roleId: ROLE_ID },
    })
  }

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
    answers = []
  }

  /** Put tickets in a sprint, as the server has them, and show it. */
  async function inSprint(sprintId: string, ...names: string[]) {
    await db.ticket.updateMany({ where: { id: { in: ids(...names) } }, data: { sprintId } })
    await refetch()
  }

  function columnNameOf(columnId: string): ColumnName {
    const name = (Object.keys(COLUMNS) as ColumnName[]).find((key) => COLUMNS[key] === columnId)
    if (!name) throw new Error(`Unknown column ${columnId}`)
    return name
  }

  function stateOf(ticket: {
    id: string
    order: number
    priority: string
    storyPoints: number | null
    sprintId: string | null
    resolution: string | null
    resolvedAt: Date | string | null
  }): TicketState {
    return {
      name: ticketName(ticket.id),
      order: ticket.order,
      priority: ticket.priority,
      storyPoints: ticket.storyPoints,
      sprintId: ticket.sprintId,
      resolution: ticket.resolution,
      resolvedAt: time(ticket.resolvedAt),
    }
  }

  const storeTickets = () =>
    useBoardStore
      .getState()
      .getColumns(PROJECT_ID)
      .flatMap((column) => column.tickets)

  function storeBoard(): Board {
    const board: Board = { todo: [], doing: [], done: [] }
    for (const column of useBoardStore.getState().getColumns(PROJECT_ID)) {
      board[columnNameOf(column.id)] = column.tickets.map(stateOf)
    }
    return board
  }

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
   * order, with the same ranks, sprints and fields; no two tickets share a
   * rank. Returns each column's tickets, top to bottom.
   */
  async function expectInSync(): Promise<Record<ColumnName, string[]>> {
    const server = await serverBoard()
    expect(storeBoard()).toEqual(server)

    const ranks = Object.values(server)
      .flat()
      .map((ticket) => ticket.order)
    expect(new Set(ranks).size).toBe(ranks.length)

    return {
      todo: server.todo.map((t) => t.name),
      doing: server.doing.map((t) => t.name),
      done: server.done.map((t) => t.name),
    }
  }

  /** The same, and no action reported an error. */
  async function expectInSyncWithoutErrors() {
    const board = await expectInSync()
    expect(showToast.error).not.toHaveBeenCalled()
    return board
  }

  /** A section (a sprint's rows, or the backlog's) top to bottom, as the database ranks it. */
  async function serverList(sprintId: string | null): Promise<string[]> {
    const tickets = await db.ticket.findMany({
      where: { projectId: PROJECT_ID, sprintId },
      orderBy: [{ order: 'asc' }, { updatedAt: 'asc' }, { number: 'asc' }],
    })
    return tickets.map((t) => ticketName(t.id))
  }

  /**
   * The table as the pages build it from the store: every ticket by rank,
   * grouped by sprint, in the order the sections are shown; `shows` is the
   * filter (search, priority, ...) that hides rows.
   */
  function shownSections(shows: (name: string) => boolean = () => true) {
    const ranked = [...storeTickets()].sort(compareTicketRank)
    const rows = (sprintId: string | null) =>
      ranked.filter((t) => (t.sprintId ?? null) === sprintId && shows(ticketName(t.id)))
    return [
      { id: SPRINT_1, tickets: rows(SPRINT_1) },
      { id: SPRINT_2, tickets: rows(SPRINT_2) },
      { id: 'backlog', tickets: rows(null) },
    ]
  }

  /** The sections of the table as the store has them: `[sprint 1, sprint 2, backlog]` names. */
  function storeLists() {
    const [sprint1, sprint2, backlog] = shownSections().map((section) =>
      section.tickets.map((t) => ticketName(t.id)),
    )
    return { sprint1, sprint2, backlog }
  }

  async function serverLists() {
    return {
      sprint1: await serverList(SPRINT_1),
      sprint2: await serverList(SPRINT_2),
      backlog: await serverList(null),
    }
  }

  /** In sync, and the table's sections read the same from the store and the database. */
  async function expectTableInSync() {
    await expectInSync()
    const server = await serverLists()
    expect(storeLists()).toEqual(server)
    return server
  }

  async function serverTicket(name: string) {
    return db.ticket.findUniqueOrThrow({ where: { id: ticketId(name) } })
  }

  function storeTicket(name: string) {
    const ticket = storeTickets().find((t) => t.id === ticketId(name))
    if (!ticket) throw new Error(`${name} is not on the board`)
    return ticket
  }

  /** The column the store shows a ticket in. */
  function storeColumn(name: string): ColumnName {
    const column = useBoardStore
      .getState()
      .getColumns(PROJECT_ID)
      .find((c) => c.tickets.some((t) => t.id === ticketId(name)))
    if (!column) throw new Error(`${name} is not on the board`)
    return columnNameOf(column.id)
  }

  return {
    PROJECT_ID,
    USER_ID,
    SPRINT_1,
    SPRINT_2,
    COLUMNS,
    ticketId,
    ticketName,
    ids,
    callRoute,
    refetch,
    otherTab,
    setup,
    cleanup,
    seed,
    loadBoard,
    inSprint,
    expectInSync,
    expectInSyncWithoutErrors,
    expectTableInSync,
    serverList,
    serverLists,
    storeLists,
    shownSections,
    serverTicket,
    storeTicket,
    storeColumn,
    columnNameOf,
    /** Every request the actions under test made (not the other session's). */
    requests: () => requests,
    clearRequests: () => {
      requests = []
      answers = []
    },
    /** What the server answered those requests with (a refused one is not in it). */
    answers: () => answers,
    /** A request of this tab, sent by hand: `PATCH /tickets/<name>`. */
    send: (method: string, path: string, body: Record<string, unknown>) =>
      callRoute(
        `/api/projects/${PROJECT_ID}${path.replace(/\/tickets\/([^/]+)$/, (_m, name) => `/tickets/${ticketId(name)}`)}`,
        {
          method,
          headers: { 'Content-Type': 'application/json', 'X-Tab-Id': 'this-tab' },
          body: JSON.stringify(body),
        },
      ),
    /** Answer the matching requests of the actions under test with a 500 (null: none). */
    refuseRequests: (matching: ((request: RecordedRequest) => boolean) | null, status = 500) => {
      refuse = matching
      refuseStatus = status
    },
    /**
     * Run `happens` once, while the next request of the actions under test is
     * on its way: after it was sent, before the server answers it.
     */
    whileNextRequestIsInFlight: (happens: () => Promise<void>) => {
      whileInFlight = async () => {
        whileInFlight = null
        await happens()
      }
    },
    /** A ticket's history as the database has it, oldest first: "field: old > new". */
    /** A ticket's sprint history as the database holds it: "Sprint 1 added", "Sprint 1 added removed". */
    serverSprintHistory: async (name: string) =>
      (
        await db.ticketSprintHistory.findMany({
          where: { ticketId: ticketId(name) },
          orderBy: { sprintId: 'asc' },
          select: { sprintId: true, entryType: true, exitStatus: true },
        })
      ).map((row) =>
        [row.sprintId === SPRINT_1 ? 'Sprint 1' : 'Sprint 2', row.entryType, row.exitStatus]
          .filter(Boolean)
          .join(' '),
      ),
    serverActivity: async (name: string) => {
      const entries = await db.ticketActivity.findMany({
        where: { ticketId: ticketId(name) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      return entries.map(
        (entry) => `${entry.field ?? entry.action}: ${entry.oldValue} > ${entry.newValue}`,
      )
    },
  }
}
