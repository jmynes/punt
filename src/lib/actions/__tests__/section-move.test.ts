/**
 * The small parts of a drop in the sprint and backlog tables. The drop itself
 * runs against the real route handlers in table-drop-parity.db.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'

vi.mock('@/hooks/queries/use-tickets', () => ({ updateTicketAPI: vi.fn() }))
vi.mock('@/lib/base-path', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/toast', () => ({ showToast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }))

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import {
  dropTicketsInSection,
  landTicketsInSection,
  sectionsLabel,
  sectionTargetOf,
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
    // It joined, and kept its rank: no placement was sent
    expect(find('c')).toMatchObject({ sprintId: 'sprint-1', order: 4 })
    expect(updateTicketAPI).toHaveBeenCalledWith(P, 'c', { sprintId: 'sprint-1' })
    expect(apiFetch).not.toHaveBeenCalled()
    const action = useUndoStore.getState().undoStack[0].action
    expect(action.type === 'sprintMove' && action.ranks).toBeUndefined()
  })
})

describe('landTicketsInSection when the server refuses a sprint change', () => {
  const target = { sprintId: 'sprint-1', name: 'Sprint 1', sprint: sprint1 }

  it('shows the refused rows where they are, and keeps the entry for the rows that moved', async () => {
    vi.mocked(updateTicketAPI).mockImplementation(async (_project, ticketId) => {
      if (ticketId === 'b') throw new Error('Sprint is completed')
      return createMockTicket()
    })

    const saved = await landTicketsInSection({
      projectId: P,
      joining: [find('a'), find('b')],
      placement: null,
      target,
      tabId: 'tab-1',
    })

    expect(saved).toBe(false)
    expect(find('a').sprintId).toBe('sprint-1')
    expect(find('b')).toMatchObject({ sprintId: null, sprint: null })
    expect(showToast.error).toHaveBeenCalledWith('Failed to move ticket', {
      description: 'Sprint is completed',
    })
    expect(useUndoStore.getState().undoStack).toHaveLength(1)
  })

  it('leaves nothing to undo when none of them moved', async () => {
    vi.mocked(updateTicketAPI).mockRejectedValue(new Error('offline'))

    const saved = await landTicketsInSection({
      projectId: P,
      joining: [find('a'), find('b')],
      placement: null,
      target,
      tabId: 'tab-1',
    })

    expect(saved).toBe(false)
    expect(names(null)).toEqual(['a', 'b', 'c'])
    expect(showToast.error).toHaveBeenCalledWith('Failed to move 2 tickets', {
      description: 'offline',
    })
    expect(useUndoStore.getState().undoStack).toEqual([])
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
