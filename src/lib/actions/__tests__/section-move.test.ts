/**
 * The small parts of a drop in the sprint and backlog tables. The drop itself
 * runs against the real route handlers in table-drop-parity.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/hooks/queries/use-tickets', () => ({ updateTicketAPI: vi.fn() }))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
  rawToast: { dismiss: vi.fn() },
  getEffectiveDuration: (duration: number) => duration,
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn(() => 'toast-1') }))
vi.mock('@/hooks/use-realtime', () => ({ getTabId: () => 'this-tab' }))

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { rawToast, showToast } from '@/lib/toast'
import { showUndoRedoToast } from '@/lib/undo-toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import {
  dropTicketsInSection,
  landTicketsInSection,
  sectionsLabel,
  sectionTargetOf,
  sendTicketsToSection,
} from '../section-move'

const P = 'p1'
const sprint1 = {
  id: 'sprint-1',
  name: 'Sprint 1',
  status: 'active' as const,
  startDate: null,
  endDate: null,
}
const sprints = [sprint1, { ...sprint1, id: 'sprint-2', name: 'Sprint 2' }]

function seed() {
  const ticket = (id: string, order: number, sprintId: string | null) =>
    createMockTicket({
      id,
      order,
      columnId: 'todo',
      projectId: P,
      sprintId,
      sprint: sprintId ? sprint1 : null,
    })
  const tickets = [
    ticket('s', 0, 'sprint-1'),
    ticket('t', 1, 'sprint-1'),
    ticket('a', 2, null),
    ticket('b', 3, null),
    ticket('c', 4, null),
  ]
  useBoardStore.setState({
    projects: {
      [P]: [{ id: 'todo', name: 'To Do', order: 0, projectId: P, tickets }] as ColumnWithTickets[],
    },
    _hasHydrated: true,
  })
}

const tickets = () => useBoardStore.getState().getColumns(P)[0].tickets
const find = (id: string) => tickets().find((t) => t.id === id) as TicketWithRelations
const sections = () => [
  { id: 'sprint-1', tickets: tickets().filter((t) => t.sprintId === 'sprint-1') },
  { id: 'backlog', tickets: tickets().filter((t) => t.sprintId === null) },
]
/** The requests that were sent: method, path, and the body. */
const sent = () =>
  vi.mocked(apiFetch).mock.calls.map(([url, init]) => ({
    request: `${init?.method} ${url}`,
    body: JSON.parse(String(init?.body)),
  }))
const refuse = (status: number, error: string) =>
  vi.mocked(apiFetch).mockResolvedValue(Response.json({ error }, { status }))
const names = (sprintId: string | null) =>
  tickets()
    .filter((t) => t.sprintId === sprintId)
    .map((t) => t.id)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(updateTicketAPI).mockResolvedValue(createMockTicket())
  vi.mocked(apiFetch).mockResolvedValue(Response.json({}))
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  seed()
})

describe('sectionTargetOf', () => {
  it('the backlog', () => {
    expect(sectionTargetOf(null, sprints)).toEqual({
      sprintId: null,
      name: 'Backlog',
      sprint: null,
    })
  })

  it('a sprint, with what a ticket shows of it', () => {
    expect(sectionTargetOf('sprint-2', [...sprints])).toEqual({
      sprintId: 'sprint-2',
      name: 'Sprint 2',
      sprint: { ...sprint1, id: 'sprint-2', name: 'Sprint 2' },
    })
  })

  it('a sprint the view has not loaded', () => {
    expect(sectionTargetOf('sprint-9', undefined)).toEqual({
      sprintId: 'sprint-9',
      name: 'Sprint',
      sprint: null,
    })
  })
})

describe('sectionsLabel', () => {
  it('names the one section the tickets are in, or says there are several', () => {
    expect(sectionsLabel([{ sprintId: null }, { sprintId: null }], sprints)).toBe('Backlog')
    expect(sectionsLabel([{ sprintId: 'sprint-1' }], sprints)).toBe('Sprint 1')
    expect(sectionsLabel([{ sprintId: 'sprint-1' }, { sprintId: null }], sprints)).toBe(
      'multiple sprints',
    )
  })
})

describe('dropTicketsInSection', () => {
  const target = { sprintId: 'sprint-1', name: 'Sprint 1', sprint: sprint1 }

  it('shows the move before the server has answered, and registers one undo entry', () => {
    const drop = dropTicketsInSection({
      projectId: P,
      sections: sections(),
      draggedIds: ['b'],
      target,
      insertAt: 1,
      tabId: 'tab-1',
    })

    // Synchronously: the caller does not wait for `saved`
    expect(names('sprint-1')).toEqual(['s', 'b', 't'])
    expect(find('b').sprint).toEqual(sprint1)
    expect(drop?.joining.map((t) => t.id)).toEqual(['b'])
    const { undoStack } = useUndoStore.getState()
    expect(undoStack.map((entry) => entry.action.type)).toEqual(['sprintMove'])
    const action = undoStack[0].action
    if (action.type !== 'sprintMove') throw new Error('expected a sprint move')
    expect(action).toMatchObject({ fromSprintName: 'Backlog', toSprintName: 'Sprint 1' })
    expect(action.ranks?.rankedIds).toEqual(['b'])
  })

  it('names where the rows came from when told', () => {
    dropTicketsInSection({
      projectId: P,
      sections: sections(),
      draggedIds: ['b'],
      target,
      insertAt: 0,
      fromLabel: 'somewhere',
      tabId: 'tab-1',
    })

    const action = useUndoStore.getState().undoStack[0].action
    expect(action.type === 'sprintMove' && action.fromSprintName).toBe('somewhere')
  })

  it('a reorder within the section is a move entry that restores the rank only', async () => {
    const drop = dropTicketsInSection({
      projectId: P,
      sections: sections(),
      draggedIds: ['c'],
      target: sectionTargetOf(null, sprints),
      insertAt: 0,
      tabId: 'tab-1',
    })

    expect(names(null)).toEqual(['c', 'a', 'b'])
    expect(drop?.joining).toEqual([])
    expect(await drop?.saved).toBe(true)
    const action = useUndoStore.getState().undoStack[0].action
    expect(action).toMatchObject({ type: 'move', rankOnly: true })
    // No sprint request: nothing changed section
    expect(updateTicketAPI).not.toHaveBeenCalled()
  })

  it('changes nothing for a row let go where it is', () => {
    expect(
      dropTicketsInSection({
        projectId: P,
        sections: sections(),
        draggedIds: ['b'],
        target: sectionTargetOf(null, sprints),
        insertAt: 1,
        tabId: 'tab-1',
      }),
    ).toBeNull()
    expect(useUndoStore.getState().undoStack).toEqual([])
    expect(apiFetch).not.toHaveBeenCalled()
  })

  it('a sorted section takes no position: a reorder is nothing, a row from elsewhere only joins', async () => {
    const sorted = { positioned: false, tabId: 'tab-1', projectId: P }
    expect(
      dropTicketsInSection({
        ...sorted,
        sections: sections(),
        draggedIds: ['c'],
        target: sectionTargetOf(null, sprints),
        insertAt: 0,
      }),
    ).toBeNull()

    const drop = dropTicketsInSection({
      ...sorted,
      sections: sections(),
      draggedIds: ['c'],
      target,
      insertAt: 0,
    })

    expect(await drop?.saved).toBe(true)
    // It joined, and kept its rank: the request names the sprint and no place
    expect(find('c')).toMatchObject({ sprintId: 'sprint-1', order: 4 })
    expect(sent()).toEqual([
      {
        request: `PATCH /api/projects/${P}/tickets`,
        body: { placements: [{ ticketIds: ['c'], sprintId: 'sprint-1' }] },
      },
    ])
    const action = useUndoStore.getState().undoStack[0].action
    expect(action.type === 'sprintMove' && action.ranks).toBeUndefined()
  })

  it('sends the sprint and the rank of everything dragged as one request', async () => {
    const drop = dropTicketsInSection({
      projectId: P,
      sections: sections(),
      draggedIds: ['b', 's'],
      target,
      insertAt: 2,
      tabId: 'tab-1',
    })

    expect(await drop?.saved).toBe(true)
    expect(names('sprint-1')).toEqual(['t', 's', 'b'])
    expect(sent()).toEqual([
      {
        request: `PATCH /api/projects/${P}/tickets`,
        body: {
          placements: [{ ticketIds: ['s', 'b'], sprintId: 'sprint-1', afterTicketId: 't' }],
        },
      },
    ])
    // Never one request per ticket: that is what could save half a move
    expect(updateTicketAPI).not.toHaveBeenCalled()
  })

  it('keeps the activity tokens of the answer in the undo entry', async () => {
    vi.mocked(apiFetch).mockResolvedValue(
      Response.json({ _activity: { undoTokens: [{ ticketId: 'b', undoToken: 'token-b' }] } }),
    )

    const drop = dropTicketsInSection({
      projectId: P,
      sections: sections(),
      draggedIds: ['b'],
      target,
      insertAt: 1,
      tabId: 'tab-1',
    })
    await drop?.saved

    expect(useUndoStore.getState().undoStack[0].activityTokens).toEqual([
      { ticketId: 'b', undoToken: 'token-b' },
    ])
  })
})

describe('landTicketsInSection when the server refuses', () => {
  const target = { sprintId: 'sprint-1', name: 'Sprint 1', sprint: sprint1 }

  it('nothing moved: every row is shown where it is, and nothing is left to undo', async () => {
    refuse(400, 'Sprint is completed')

    const saved = await landTicketsInSection({
      projectId: P,
      joining: [find('a'), find('b')],
      placement: { ticketIds: ['a', 'b'], afterTicketId: 's' },
      target,
      tabId: 'tab-1',
    })

    expect(saved).toBe(false)
    expect(names('sprint-1')).toEqual(['s', 't'])
    expect(names(null)).toEqual(['a', 'b', 'c'])
    expect(find('b')).toMatchObject({ sprintId: null, sprint: null })
    expect(showToast.error).toHaveBeenCalledWith('Failed to move 2 tickets', {
      description: 'Sprint is completed',
    })
    expect(useUndoStore.getState().undoStack).toEqual([])
  })

  it('takes back only its own move: a row sent elsewhere meanwhile stays there', async () => {
    let answer: (response: Response) => void = () => {}
    vi.mocked(apiFetch).mockReturnValue(
      new Promise<Response>((resolve) => {
        answer = resolve
      }),
    )

    const saved = landTicketsInSection({
      projectId: P,
      joining: [find('a'), find('b')],
      placement: null,
      target,
      tabId: 'tab-1',
    })
    // While the request is on its way: b goes to another sprint, c is renamed
    useBoardStore.getState().updateTicket(P, 'b', { sprintId: 'sprint-2' })
    useBoardStore.getState().updateTicket(P, 'c', { title: 'renamed' })
    answer(Response.json({ error: 'offline' }, { status: 500 }))

    expect(await saved).toBe(false)
    expect(find('a').sprintId).toBeNull()
    expect(find('b').sprintId).toBe('sprint-2')
    expect(find('c').title).toBe('renamed')
  })

  it('has nothing to do without rows to join or a place to rank at', async () => {
    expect(
      await landTicketsInSection({
        projectId: P,
        joining: [],
        placement: null,
        target,
        tabId: 'tab-1',
      }),
    ).toBe(true)
    expect(useUndoStore.getState().undoStack).toEqual([])
  })

  it('names the sections the rows came from in the undo entry', async () => {
    await landTicketsInSection({
      projectId: P,
      joining: [find('a'), find('s')],
      placement: null,
      target: { sprintId: 'sprint-2', name: 'Sprint 2' },
      tabId: 'tab-1',
    })

    const action = useUndoStore.getState().undoStack[0].action
    expect(action.type === 'sprintMove' && action.fromSprintName).toBe('multiple locations')
  })
})

describe('sendTicketsToSection (context menu: Add to sprint, Remove from sprint)', () => {
  const target = { sprintId: 'sprint-1', name: 'Sprint 1', sprint: sprint1 }
  const send = () =>
    sendTicketsToSection({
      projectId: P,
      tickets: [find('a'), find('c')],
      target,
      fromLabel: 'Backlog',
      toast: { title: '2 tickets added to Sprint 1', description: 'P-1, P-3' },
      tabId: 'tab-1',
    })

  it('shows and announces the move at once, and sends one request for all the tickets', async () => {
    const saved = send()

    expect(names('sprint-1')).toEqual(['s', 't', 'a', 'c'])
    expect(showUndoRedoToast).toHaveBeenCalledWith(
      'success',
      expect.objectContaining({ title: '2 tickets added to Sprint 1' }),
    )
    expect(await saved).toBe(true)
    expect(sent()).toEqual([
      {
        request: `PATCH /api/projects/${P}/tickets`,
        body: { placements: [{ ticketIds: ['a', 'c'], sprintId: 'sprint-1' }] },
      },
    ])
    expect(rawToast.dismiss).not.toHaveBeenCalled()
    expect(useUndoStore.getState().undoStack.map((entry) => entry.action.type)).toEqual([
      'sprintMove',
    ])
  })

  it('a refusal takes the announcement back with the move', async () => {
    refuse(500, 'Server error')

    expect(await send()).toBe(false)

    expect(names(null)).toEqual(['a', 'b', 'c'])
    expect(rawToast.dismiss).toHaveBeenCalledWith('toast-1')
    expect(showToast.error).toHaveBeenCalledWith('Failed to move 2 tickets', {
      description: 'Server error',
    })
    expect(useUndoStore.getState().undoStack).toEqual([])
  })
})
