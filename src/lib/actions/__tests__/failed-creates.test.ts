import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { TicketBatchError } from '@/lib/data-provider'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import { discardFailedCreates } from '../failed-creates'

vi.mock('@/lib/toast', () => ({
  showToast: { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}))

const PROJECT_ID = 'project-1'
const OPTIMISTIC_IDS = ['temp-a', 'temp-b', 'temp-c', 'temp-d']

function boardIds() {
  return useBoardStore
    .getState()
    .getColumns(PROJECT_ID)
    .flatMap((c) => c.tickets.map((t) => t.id))
}

describe('discardFailedCreates', () => {
  const optimistic = OPTIMISTIC_IDS.map((id, i) =>
    createMockTicket({ id, number: i + 2, columnId: 'col-1', title: `Copy ${i + 1}` }),
  )

  beforeEach(() => {
    vi.clearAllMocks()
    const existing = createMockTicket({ id: 'existing', number: 1, columnId: 'col-1' })
    useBoardStore.setState({
      projects: {
        [PROJECT_ID]: [
          {
            id: 'col-1',
            name: 'To Do',
            order: 0,
            projectId: PROJECT_ID,
            tickets: [existing, ...optimistic],
          },
        ],
      },
      _hasHydrated: true,
    })
    useSelectionStore.setState({
      selectedTicketIds: new Set(['existing', ...OPTIMISTIC_IDS]),
      copiedTicketIds: [],
    })
    useUIStore.setState({ activeTicketId: null })
  })

  const discard = (overrides: Partial<Parameters<typeof discardFailedCreates>[0]> = {}) =>
    discardFailedCreates({
      projectId: PROJECT_ID,
      tickets: optimistic,
      verb: 'pasted',
      error: new Error('boom'),
      ...overrides,
    })

  it('removes every optimistic row, since a failed batch saved nothing', () => {
    discard()

    expect(boardIds()).toEqual(['existing'])
  })

  it('tells the user that none of the tickets were saved, with the reason', () => {
    discard({ error: new Error('Internal server error') })

    expect(showToast.error).toHaveBeenCalledTimes(1)
    const [title, options] = vi.mocked(showToast.error).mock.calls[0]
    expect(title).toBe('4 tickets could not be pasted')
    expect(options?.description).toContain('Internal server error')
    expect(options?.description).toContain('None of them was saved')
  })

  it('uses the given verb and the singular for a single ticket', () => {
    discard({ tickets: [optimistic[0]], verb: 'restored' })

    const [title, options] = vi.mocked(showToast.error).mock.calls[0]
    expect(title).toBe('Ticket could not be restored')
    expect(options?.description).toContain('It was not saved')
  })

  it('names the ticket the server refused', () => {
    discard({ error: new TicketBatchError('Assignee must be a project member', 2) })

    const [, options] = vi.mocked(showToast.error).mock.calls[0]
    expect(options?.description).toContain('"Copy 3"')
    expect(options?.description).toContain('Assignee must be a project member')
  })

  it('tells the user how to try again when given a hint', () => {
    discard({ retryHint: 'Press Ctrl+Z to try again.' })

    const [, options] = vi.mocked(showToast.error).mock.calls[0]
    expect(options?.description).toContain('Press Ctrl+Z to try again.')
  })

  it('falls back to a generic reason when the error carries no message', () => {
    discard({ error: undefined })

    const [, options] = vi.mocked(showToast.error).mock.calls[0]
    expect(options?.description).toContain('The request failed')
  })

  it('takes back the toast that announced success', () => {
    discard({ optimisticToastId: 'pasted-toast' })

    expect(showToast.dismiss).toHaveBeenCalledWith('pasted-toast')
  })

  it('never dismisses every toast when it was given no toast to take back', () => {
    discard()

    expect(showToast.dismiss).not.toHaveBeenCalled()
  })

  it('deselects the removed tickets and leaves other tickets selected', () => {
    discard()

    expect([...useSelectionStore.getState().selectedTicketIds]).toEqual(['existing'])
  })

  it('closes the drawer when it shows a removed ticket', () => {
    useUIStore.setState({ activeTicketId: 'temp-b' })

    discard()

    expect(useUIStore.getState().activeTicketId).toBeNull()
  })

  it('leaves the drawer open when it shows another ticket', () => {
    useUIStore.setState({ activeTicketId: 'existing' })

    discard()

    expect(useUIStore.getState().activeTicketId).toBe('existing')
  })
})
