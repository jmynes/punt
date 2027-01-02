/**
 * Deleting a column from the board's column menu (PUNT-501). The board shows
 * only the tickets of the sprint that match the filters; the column is deleted
 * with everything in it, so the dialog speaks of all its tickets.
 */

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { columnKeys, ticketKeys } from '@/hooks/queries/use-tickets'
import { apiFetch } from '@/lib/base-path'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useUndoStore } from '@/stores/undo-store'
import type { Column, ColumnWithTickets } from '@/types'
import { ColumnMenu } from '../column-menu'

vi.mock('@/lib/base-path', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/base-path')>()),
  apiFetch: vi.fn(),
}))
vi.mock('@/hooks/use-permissions', () => ({ useHasPermission: () => true }))
vi.mock('@/lib/toast', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/toast')>()),
  showToast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('@/lib/undo-toast', () => ({ showUndoRedoToast: vi.fn() }))

const P = 'p1'
const KEY = 'PUNT'
const fetchMock = vi.mocked(apiFetch)
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function column(id: string, order: number, numbers: number[]): ColumnWithTickets {
  return {
    id,
    name: id,
    icon: null,
    color: null,
    order,
    projectId: P,
    tickets: numbers.map((number) =>
      createMockTicket({ id: `t${number}`, number, columnId: id, order: number, projectId: P }),
    ),
  } as ColumnWithTickets
}

/** What the server has stored: the answers to GET. */
let stored: ColumnWithTickets[]
/** The answers to DELETE, in turn. */
let deleteAnswers: Response[]
const deletes = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([url]) => url)

/** The menu as the board renders it: the column with the cards it shows, next to the store's. */
function Menu({ columnId, shown }: { columnId: string; shown: number[] }) {
  const { getColumns } = useBoardStore()
  const all = getColumns(P)
  const own = all.find((c) => c.id === columnId)
  if (!own) return null
  const tickets = own.tickets.filter((t) => shown.includes(t.number))
  return <ColumnMenu column={{ ...own, tickets }} projectId={P} projectKey={KEY} allColumns={all} />
}

async function openDelete(columnId: string, shown: number[], board: ColumnWithTickets[]) {
  useBoardStore.setState({ projects: { [P]: board }, _hasHydrated: true })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const user = userEvent.setup()
  // The queries of the board page, which a refetch goes through
  client.setQueryDefaults(columnKeys.byProject(P), {
    queryFn: async (): Promise<Column[]> => stored.map(({ tickets: _, ...c }) => c as Column),
  })
  client.setQueryDefaults(ticketKeys.byProject(P), {
    queryFn: async () => stored.flatMap((c) => c.tickets),
  })
  for (const queryKey of [columnKeys.byProject(P), ticketKeys.byProject(P)]) {
    new QueryObserver(client, { queryKey, staleTime: Number.POSITIVE_INFINITY }).subscribe(() => {})
  }
  render(
    <QueryClientProvider client={client}>
      <Menu columnId={columnId} shown={shown} />
    </QueryClientProvider>,
  )
  await user.click(screen.getByRole('button'))
  await user.click(await screen.findByRole('menuitem', { name: 'Delete column' }))
  return { user, dialog: await screen.findByRole('alertdialog') }
}

beforeEach(() => {
  vi.clearAllMocks()
  // Radix asks for these; jsdom does not have them
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.scrollIntoView = () => {}
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  useUndoStore.setState({ undoStack: [], redoStack: [], isProcessing: false })
  deleteAnswers = []
  fetchMock.mockImplementation(async (_url, init) => {
    if (init?.method === 'DELETE') return deleteAnswers.shift() ?? answer({ error: 'no' }, 500)
    return answer([])
  })
})

describe('deleting a column', () => {
  it('counts and names the tickets the board does not show, and asks where they go', async () => {
    const board = [column('todo', 0, [1, 2, 3]), column('doing', 1, [4, 5]), column('done', 2, [6])]
    stored = board
    const { user, dialog } = await openDelete('todo', [1], board)

    expect(dialog).toHaveTextContent('This column contains 3 tickets')
    expect(dialog).toHaveTextContent('2 of them are not shown on the board')
    expect(dialog).toHaveTextContent('PUNT-1, PUNT-2, PUNT-3')

    await user.click(screen.getByRole('combobox'))
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'doing (2 tickets)',
      'done (1 ticket)',
    ])
    await user.click(screen.getByRole('option', { name: 'done (1 ticket)' }))

    deleteAnswers = [answer({ success: true, movedTicketIds: ['t1', 't2', 't3'] })]
    await user.click(screen.getByRole('button', { name: 'Delete column' }))

    await waitFor(() => expect(useUndoStore.getState().undoStack).toHaveLength(1))
    expect(deletes()).toEqual(['/api/projects/PUNT/columns/todo?moveTicketsTo=done'])
    // The undo has the hidden tickets too
    expect(useUndoStore.getState().undoStack[0].action).toMatchObject({
      type: 'columnDelete',
      movedToColumnId: 'done',
      movedTicketIds: ['t1', 't2', 't3'],
    })
  })

  it('a column without tickets is deleted without a question', async () => {
    const board = [column('todo', 0, []), column('doing', 1, [4])]
    stored = board
    const { user, dialog } = await openDelete('todo', [], board)
    expect(dialog).not.toHaveTextContent('contains')
    expect(screen.queryByRole('combobox')).toBeNull()

    deleteAnswers = [answer({ success: true, movedTicketIds: [] })]
    await user.click(screen.getByRole('button', { name: 'Delete column' }))

    await waitFor(() => expect(useUndoStore.getState().undoStack).toHaveLength(1))
    expect(deletes()).toEqual(['/api/projects/PUNT/columns/todo'])
  })

  it('a tab that is behind: the refusal brings up the tickets and the choice', async () => {
    stored = [column('todo', 0, [1, 2]), column('doing', 1, [4])]
    const { user, dialog } = await openDelete('todo', [], [column('todo', 0, []), stored[1]])
    expect(dialog).not.toHaveTextContent('contains')

    deleteAnswers = [
      answer({ error: 'Column has 2 ticket(s).', ticketCount: 2 }, 400),
      answer({ success: true, movedTicketIds: ['t1', 't2'] }),
    ]
    await user.click(screen.getByRole('button', { name: 'Delete column' }))

    await waitFor(() => expect(dialog).toHaveTextContent('This column contains 2 tickets'))
    expect(dialog).toHaveTextContent('PUNT-1, PUNT-2')
    expect(screen.getByRole('combobox')).toHaveTextContent('doing (1 ticket)')
    expect(showToast.error).toHaveBeenCalledTimes(1)
    expect(useUndoStore.getState().undoStack).toEqual([])

    await user.click(screen.getByRole('button', { name: 'Delete column' }))
    await waitFor(() => expect(useUndoStore.getState().undoStack).toHaveLength(1))
    expect(deletes()).toEqual([
      '/api/projects/PUNT/columns/todo',
      '/api/projects/PUNT/columns/todo?moveTicketsTo=doing',
    ])
  })

  it('a target that was deleted elsewhere gives way to one that exists', async () => {
    stored = [column('todo', 0, [1]), column('done', 2, [6])]
    const { user } = await openDelete(
      'todo',
      [1],
      [column('todo', 0, [1]), column('doing', 1, []), column('done', 2, [6])],
    )
    deleteAnswers = [answer({ error: 'Target column not found' }, 400)]
    await user.click(screen.getByRole('button', { name: 'Delete column' }))

    await waitFor(() => expect(screen.getByRole('combobox')).toHaveTextContent('done (1 ticket)'))
    deleteAnswers = [answer({ success: true, movedTicketIds: ['t1'] })]
    await user.click(screen.getByRole('button', { name: 'Delete column' }))
    await waitFor(() =>
      expect(deletes().at(-1)).toBe('/api/projects/PUNT/columns/todo?moveTicketsTo=done'),
    )
  })
})

describe('moving a column', () => {
  it('says that it failed, and not also that it worked', async () => {
    const board = [column('todo', 0, []), column('doing', 1, [])]
    useBoardStore.setState({ projects: { [P]: board }, _hasHydrated: true })
    fetchMock.mockImplementation(async () => answer({ error: 'no' }, 500))
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Menu columnId="todo" shown={[]} />
      </QueryClientProvider>,
    )
    await user.click(screen.getByRole('button'))
    await user.click(await screen.findByRole('menuitem', { name: 'Move right' }))

    await waitFor(() => expect(showToast.error).toHaveBeenCalledTimes(1))
    expect(showToast.success).not.toHaveBeenCalled()
  })
})
