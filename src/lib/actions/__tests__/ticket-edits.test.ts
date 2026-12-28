import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockLabel, createMockTicket, createMockUser } from '@/__tests__/utils/mocks'
import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import { isDemoMode } from '@/lib/demo'
import { demoStorage } from '@/lib/demo/demo-storage'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'
import { boardPlaces } from '../column-restore'
import {
  buildEditRestoreSteps,
  editedFields,
  effectiveTicketChanges,
  recordTicketEdit,
  restoreTicketEdits,
} from '../ticket-edits'

vi.mock('@/lib/demo', () => ({ isDemoMode: vi.fn(() => false) }))
vi.mock('@/lib/demo/demo-storage', () => ({ demoStorage: { updateTicket: vi.fn() } }))
vi.mock('@/hooks/queries/use-tickets', () => ({ updateTicketAPI: vi.fn() }))

const PROJECT_ID = 'project-1'

function ticket(id: string, columnId: string, order: number, extra = {}): TicketWithRelations {
  return createMockTicket({ id, columnId, order, projectId: PROJECT_ID, title: id, ...extra })
}

function board(): ColumnWithTickets[] {
  return [
    {
      id: 'todo',
      name: 'To Do',
      order: 0,
      projectId: PROJECT_ID,
      tickets: [ticket('a', 'todo', 0), ticket('b', 'todo', 1), ticket('c', 'todo', 2)],
    },
    {
      id: 'doing',
      name: 'In Progress',
      order: 1,
      projectId: PROJECT_ID,
      tickets: [ticket('x', 'doing', 3)],
    },
    { id: 'done', name: 'Done', order: 2, projectId: PROJECT_ID, tickets: [] },
  ] as ColumnWithTickets[]
}

function show(columns: ColumnWithTickets[]) {
  useBoardStore.setState({ projects: { [PROJECT_ID]: columns }, _hasHydrated: true })
}

function shown() {
  return useBoardStore.getState().getColumns(PROJECT_ID)
}

function find(id: string) {
  const found = shown()
    .flatMap((column) => column.tickets)
    .find((t) => t.id === id)
  if (!found) throw new Error(`${id} is not on the board`)
  return found
}

function layout() {
  return Object.fromEntries(shown().map((column) => [column.id, column.tickets.map((t) => t.id)]))
}

describe('editedFields', () => {
  const before = ticket('a', 'todo', 4, {
    priority: 'medium',
    dueDate: new Date('2026-01-10T00:00:00Z'),
    labels: [createMockLabel({ id: 'l1' })],
  })

  it('holds only the fields that differ, with the old and the new value', () => {
    const after = { ...before, title: 'renamed', priority: 'high' as const }

    expect(editedFields(before, after)).toEqual({
      undo: { title: 'a', priority: 'medium' },
      redo: { title: 'renamed', priority: 'high' },
    })
  })

  it('never holds the rank or the update time, even when they differ', () => {
    const after = { ...before, order: 0, updatedAt: new Date('2030-01-01'), title: 'renamed' }

    const { undo, redo } = editedFields(before, after)

    expect(Object.keys(undo)).toEqual(['title'])
    expect(Object.keys(redo)).toEqual(['title'])
  })

  it('compares dates by their time and relations by their content', () => {
    const after = {
      ...before,
      // The same values in new objects: nothing was edited
      dueDate: new Date('2026-01-10T00:00:00Z'),
      labels: [createMockLabel({ id: 'l1' })],
      creator: { ...before.creator },
    }

    expect(editedFields(before, after)).toEqual({ undo: {}, redo: {} })
  })

  it('treats a missing value and null as the same', () => {
    const after = { ...before, estimate: null, description: null }
    const sparse = { ...before, estimate: undefined, description: undefined }

    expect(editedFields(sparse as never, after as never)).toEqual({ undo: {}, redo: {} })
  })

  it('holds a relation together with its id', () => {
    const assignee = createMockUser({ id: 'u2', name: 'Someone' })
    const after = { ...before, assigneeId: 'u2', assignee, labels: [] }

    expect(editedFields(before, after).undo).toEqual({
      assigneeId: null,
      assignee: null,
      labels: before.labels,
    })
  })
})

describe('effectiveTicketChanges', () => {
  const columns = board()
  const open = columns[0].tickets[0]

  it('leaves an edit of other fields as it is', () => {
    expect(effectiveTicketChanges(open, { title: 'x', priority: 'low' }, columns)).toEqual({
      title: 'x',
      priority: 'low',
    })
  })

  it('a resolution moves the ticket to the Done column and sets the time', () => {
    const changes = effectiveTicketChanges(open, { resolution: 'Duplicate' }, columns)

    expect(changes).toMatchObject({ resolution: 'Duplicate', columnId: 'done' })
    expect(changes.resolvedAt).toBeInstanceOf(Date)
  })

  it('a move to Done resolves the ticket, a move out of Done reopens it', () => {
    expect(effectiveTicketChanges(open, { columnId: 'done' }, columns)).toMatchObject({
      columnId: 'done',
      resolution: 'Done',
    })

    const resolved = ticket('r', 'done', 9, { resolution: 'Done', resolvedAt: new Date() })
    expect(effectiveTicketChanges(resolved, { columnId: 'todo' }, columns)).toEqual({
      columnId: 'todo',
      resolution: null,
      resolvedAt: null,
    })
  })

  it('keeps a resolution that is given with the column', () => {
    expect(
      effectiveTicketChanges(open, { columnId: 'done', resolution: "Won't Fix" }, columns),
    ).toMatchObject({ columnId: 'done', resolution: "Won't Fix" })
  })
})

describe('buildEditRestoreSteps', () => {
  const columns = board()
  const [a, b] = columns[0].tickets

  it('one step per edited ticket, with the changed fields only', () => {
    const edits = [
      { ticketId: 'a', before: a, after: { ...a, priority: 'high' as const } },
      { ticketId: 'b', before: b, after: { ...b, storyPoints: 13, title: 'B' } },
    ]

    expect(buildEditRestoreSteps(edits, 'undo', columns)).toEqual([
      { ticketId: 'a', fields: { priority: 'medium' }, position: {} },
      { ticketId: 'b', fields: { storyPoints: 5, title: 'b' }, position: {} },
    ])
    expect(buildEditRestoreSteps(edits, 'redo', columns)).toEqual([
      { ticketId: 'a', fields: { priority: 'high' }, position: {} },
      { ticketId: 'b', fields: { storyPoints: 13, title: 'B' }, position: {} },
    ])
  })

  it('leaves out tickets that are gone and edits that changed nothing', () => {
    const gone = ticket('gone', 'todo', 7)
    const edits = [
      { ticketId: 'gone', before: gone, after: { ...gone, title: 'x' } },
      { ticketId: 'a', before: a, after: { ...a, updatedAt: new Date() } },
    ]

    expect(buildEditRestoreSteps(edits, 'undo', columns)).toEqual([])
  })

  it('undo of a status change names the neighbour the ticket had; redo does not', () => {
    // b went from "todo" to "doing" (the bottom)
    const moved: ColumnWithTickets[] = [
      { ...columns[0], tickets: [a, columns[0].tickets[2]] },
      { ...columns[1], tickets: [columns[1].tickets[0], { ...b, columnId: 'doing', order: 4 }] },
      columns[2],
    ]
    const edits = [{ ticketId: 'b', before: b, after: { ...b, columnId: 'doing' } }]

    expect(buildEditRestoreSteps(edits, 'undo', moved, boardPlaces(columns))).toEqual([
      { ticketId: 'b', fields: { columnId: 'todo' }, position: { afterTicketId: 'a' } },
    ])
    // Without the places the entry did not keep: a plain status change
    expect(buildEditRestoreSteps(edits, 'undo', moved)).toEqual([
      { ticketId: 'b', fields: { columnId: 'todo' }, position: {} },
    ])
    expect(buildEditRestoreSteps(edits, 'redo', columns, boardPlaces(columns))).toEqual([
      { ticketId: 'b', fields: { columnId: 'doing' }, position: {} },
    ])
  })
})

describe('restoreTicketEdits', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(isDemoMode).mockReturnValue(false)
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    show(board())
  })

  it('writes back only the edited field, to the store and to the server', async () => {
    const before = find('b')
    const edits = [{ ticketId: 'b', before, after: { ...before, title: 'edited' } }]
    // Since the edit: the title was applied, and b was ranked elsewhere and re-prioritised
    show(
      shown().map((column) => ({
        ...column,
        tickets: column.tickets
          .map((t) =>
            t.id === 'b' ? { ...t, title: 'edited', order: 9, priority: 'critical' as const } : t,
          )
          .sort((x, y) => x.order - y.order),
      })),
    )

    const restore = restoreTicketEdits(PROJECT_ID, edits, 'undo')

    expect(find('b')).toMatchObject({ title: 'b', order: 9, priority: 'critical' })
    expect(layout().todo).toEqual(['a', 'c', 'b'])
    expect(restore.placesBefore).toBeUndefined()

    await restore.persist()
    // The fields, no position, and (without a token) nothing about history
    expect(vi.mocked(updateTicketAPI).mock.calls).toEqual([
      [PROJECT_ID, 'b', { title: 'b' }, {}, undefined],
    ])
  })

  it('sends nothing for a field the server does not store', async () => {
    const before = find('b')
    const edits = [
      { ticketId: 'b', before, after: { ...before, _count: { comments: 3 } } as never },
    ]

    await restoreTicketEdits(PROJECT_ID, edits, 'undo').persist()

    expect(updateTicketAPI).not.toHaveBeenCalled()
  })

  it('undo of a status change puts the ticket back by its neighbour, in store and request', async () => {
    const places = boardPlaces(shown())
    const before = find('a')
    useBoardStore.getState().updateTicket(PROJECT_ID, 'a', { columnId: 'doing' })
    expect(layout()).toEqual({ todo: ['b', 'c'], doing: ['x', 'a'], done: [] })
    const edits = [{ ticketId: 'a', before, after: { ...before, columnId: 'doing' } }]

    const restore = restoreTicketEdits(PROJECT_ID, edits, 'undo', places)

    expect(layout()).toEqual({ todo: ['a', 'b', 'c'], doing: ['x'], done: [] })
    await restore.persist()
    expect(vi.mocked(updateTicketAPI).mock.calls).toEqual([
      [PROJECT_ID, 'a', { columnId: 'todo' }, { beforeTicketId: 'b' }, undefined],
    ])
  })

  it('persist sends the tokens it is given for a ticket, and hands every answer on', async () => {
    const before = find('b')
    const edits = [{ ticketId: 'b', before, after: { ...before, title: 'renamed' } }]
    useBoardStore.getState().updateTicket(PROJECT_ID, 'b', { title: 'renamed' })
    const answer = { ...before, _activity: { undoToken: 'next' } }
    vi.mocked(updateTicketAPI).mockResolvedValue(answer as never)
    const answers: unknown[] = []

    // Undo: tokens out, nobody listening for answers. The request is sent all the same.
    await restoreTicketEdits(PROJECT_ID, edits, 'undo').persist({
      tokensFor: (ticketId) => [`token-of-${ticketId}`],
    })
    // Redo: no tokens, the answer is kept
    await restoreTicketEdits(PROJECT_ID, edits, 'redo').persist({
      onAnswer: (received) => answers.push(received),
    })

    expect(vi.mocked(updateTicketAPI).mock.calls.map((call) => call[4])).toEqual([
      ['token-of-b'],
      undefined,
    ])
    expect(answers).toEqual([answer])
  })

  it('redo of a status change is a status change again, and remembers where the ticket was', () => {
    const before = find('a')
    const edits = [{ ticketId: 'a', before, after: { ...before, columnId: 'doing' } }]

    const restore = restoreTicketEdits(PROJECT_ID, edits, 'redo')

    expect(layout()).toEqual({ todo: ['b', 'c'], doing: ['x', 'a'], done: [] })
    expect(restore.placesBefore?.[0].tickets.map((t) => t.id)).toEqual(['a', 'b', 'c'])
  })

  it('in demo mode stores the fields, and the positions that changed', async () => {
    vi.mocked(isDemoMode).mockReturnValue(true)
    const places = boardPlaces(shown())
    const before = find('c')
    useBoardStore.getState().updateTicket(PROJECT_ID, 'c', { columnId: 'doing', title: 'C' })
    const edits = [{ ticketId: 'c', before, after: { ...before, columnId: 'doing', title: 'C' } }]

    await restoreTicketEdits(PROJECT_ID, edits, 'undo', places).persist()

    expect(updateTicketAPI).not.toHaveBeenCalled()
    const calls = vi.mocked(demoStorage.updateTicket).mock.calls
    expect(calls).toContainEqual([PROJECT_ID, 'c', { columnId: 'todo', order: 2 }])
    expect(calls).toContainEqual([PROJECT_ID, 'c', { title: 'c' }])
  })
})

describe('recordTicketEdit', () => {
  beforeEach(() => {
    useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
    show(board())
  })

  function lastUpdate() {
    const entry = useUndoStore.getState().undoStack.at(-1)
    if (entry?.action.type !== 'update') throw new Error('expected an update entry')
    return entry.action
  }

  it('registers the ticket before and after the edit', () => {
    const before = find('b')

    recordTicketEdit(PROJECT_ID, before, { title: 'edited' })

    const action = lastUpdate()
    expect(action.tickets).toHaveLength(1)
    expect(action.tickets[0]).toMatchObject({
      ticketId: 'b',
      before: { title: 'b' },
      after: { title: 'edited' },
    })
    expect(action.placesBefore).toBeUndefined()
  })

  it('remembers where the tickets sat when the edit changes the column', () => {
    recordTicketEdit(PROJECT_ID, find('b'), { columnId: 'doing' })

    expect(lastUpdate().placesBefore?.map((c) => c.tickets.map((t) => t.id))).toEqual([
      ['a', 'b', 'c'],
      ['x'],
      [],
    ])
  })
})

/**
 * The handlers that carry out Ctrl+Z / Ctrl+Y and the drawer's save live in
 * components too large to render in a test. These checks keep them wired to
 * the units tested above (and in undo-parity.db.test.ts).
 */
describe('wiring', () => {
  // Ctrl+Z / Ctrl+Y: the key handler hands over to the dispatcher
  const shortcuts = readFileSync('src/lib/actions/undo-dispatch.ts', 'utf8')
  const keys = readFileSync('src/components/keyboard-shortcuts.tsx', 'utf8')
  const drawer = readFileSync('src/components/tickets/ticket-detail-drawer.tsx', 'utf8')

  const undoEntries = readFileSync('src/lib/actions/undo-entries.ts', 'utf8')

  it('undo and redo of an edit go through restoreTicketEdits', () => {
    expect(shortcuts).toContain('undoEdit(entry)')
    expect(shortcuts).toContain('redoEdit(entry)')
    expect(undoEntries).toMatch(/restoreTicketEdits\(projectId, action\.tickets, 'undo'/)
    expect(undoEntries).toMatch(/restoreTicketEdits\(projectId, action\.tickets, 'redo'/)
  })

  it('no undo or redo sends a whole ticket snapshot', () => {
    for (const source of [shortcuts, undoEntries]) {
      expect(source).not.toMatch(/updateTicketAPI\([^)]*\.(before|after)\b/)
      expect(source).not.toMatch(/updateTicket\([^)]*item\.(before|after)\b/)
    }
  })

  it('undo and redo of a move go through restoreTicketPlaces, never a snapshot swap', () => {
    expect(shortcuts).toContain('undoMove(entry)')
    expect(shortcuts).toContain('redoMove(entry)')
    expect(undoEntries).toContain(
      'restoreTicketPlaces(projectId, action.placesBefore, action.moves',
    )
    expect(undoEntries).toContain('restoreTicketPlaces(projectId, action.placesAfter, action.moves')
    expect(shortcuts).not.toMatch(/setColumns\(entry\.projectId,\s*restoredColumns\)/)
    expect(undoEntries).not.toMatch(/setColumns\(/)
  })

  it('undo and redo of a sprint change go through restoreSprintMove', () => {
    expect(shortcuts).toContain('undoSprintMove(entry)')
    expect(shortcuts).toContain('redoSprintMove(entry)')
  })

  it('a failed undo or redo of these shows what is stored', () => {
    expect(
      shortcuts.match(/return announced\((undo|redo)(Edit|Move|SprintMove)\(entry\)/g)?.length,
    ).toBe(6)
    // Fetched and put on the board (show-stored.test.tsx): invalidating the
    // query alone leaves the failed step on the screen
    expect(shortcuts).toContain('await showStoredBoard(queryClient, entry.projectId)')
  })

  it('the key handler does nothing but hand over: no undo logic is left in the component', () => {
    expect(keys).toContain('void runUndo(queryClient)')
    expect(keys).toContain('void runRedo(queryClient)')
    expect(keys).not.toMatch(/popUndo|popRedo|pushRedo|setProcessing/)
  })

  it('the drawer registers its edits through recordTicketEdit, with coupled changes', () => {
    expect(drawer).toContain('const undoEntry = recordTicketEdit(projectId, oldTicket, changes)')
    expect(drawer).toContain('effectiveTicketChanges(')
    expect(drawer).not.toContain('pushUpdate(')
  })

  it('the drawer sends what the user changed, not the coupled change', () => {
    expect(drawer).toMatch(
      /ticketId: oldTicket\.id,\s*updates,\s*previousTicket: oldTicket,\s*undoEntry,/,
    )
    expect(drawer).not.toMatch(/updates: changes/)
    // The date a ticket was resolved on is the server's to set
    expect(drawer).not.toMatch(/updates\.resolvedAt\s*=/)
  })
})
