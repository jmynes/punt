import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { showToast } from '@/lib/toast'
import { useBoardStore } from '@/stores/board-store'
import { useSelectionStore } from '@/stores/selection-store'
import { useUIStore } from '@/stores/ui-store'
import type { TicketWithRelations } from '@/types'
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

/** The server's answer when only the given optimistic tickets were saved. */
function savedOnly(...optimisticIds: string[]) {
  const map = new Map<string, TicketWithRelations>()
  for (const id of optimisticIds) {
    map.set(id, createMockTicket({ id: `server-${id}`, columnId: 'col-1' }))
  }
  return map
}

describe('discardFailedCreates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const existing = createMockTicket({ id: 'existing', number: 1, columnId: 'col-1' })
    const optimistic = OPTIMISTIC_IDS.map((id, i) =>
      createMockTicket({ id, number: i + 2, columnId: 'col-1' }),
    )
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
    useSelectionStore.setState({ selectedTicketIds: new Set(OPTIMISTIC_IDS), copiedTicketIds: [] })
    useUIStore.setState({ activeTicketId: null })
  })

  it('does nothing when every ticket was saved', () => {
    const failed = discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly(...OPTIMISTIC_IDS),
      verb: 'pasted',
      optimisticToastId: 'toast-1',
    })

    expect(failed).toBe(0)
    expect(boardIds()).toEqual(['existing', ...OPTIMISTIC_IDS])
    expect(showToast.error).not.toHaveBeenCalled()
    expect(showToast.dismiss).not.toHaveBeenCalled()
  })

  it('removes the rows of the tickets that were not saved and keeps the others', () => {
    const failed = discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a', 'temp-c'),
      verb: 'pasted',
    })

    expect(failed).toBe(2)
    expect(boardIds()).toEqual(['existing', 'temp-a', 'temp-c'])
  })

  it('tells the user how many of the tickets failed', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a', 'temp-c'),
      verb: 'pasted',
    })

    expect(showToast.error).toHaveBeenCalledTimes(1)
    expect(showToast.error).toHaveBeenCalledWith(
      '2 of 4 tickets could not be pasted',
      expect.objectContaining({ description: expect.stringContaining('removed') }),
    )
  })

  it('uses the given verb in the message', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a'),
      verb: 'restored',
    })

    expect(showToast.error).toHaveBeenCalledWith(
      '3 of 4 tickets could not be restored',
      expect.anything(),
    )
  })

  it('says so when none of several tickets were saved', () => {
    const failed = discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: new Map(),
      verb: 'pasted',
    })

    expect(failed).toBe(4)
    expect(boardIds()).toEqual(['existing'])
    expect(showToast.error).toHaveBeenCalledWith(
      'None of the 4 tickets could be pasted',
      expect.anything(),
    )
  })

  it('uses the singular for a single ticket', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: ['temp-a'],
      serverTickets: new Map(),
      verb: 'pasted',
    })

    expect(showToast.error).toHaveBeenCalledWith('Ticket could not be pasted', expect.anything())
  })

  it('takes back the toast that announced success', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a'),
      verb: 'pasted',
      optimisticToastId: 'toast-1',
    })

    expect(showToast.dismiss).toHaveBeenCalledWith('toast-1')
  })

  it('never dismisses every toast when it was given no toast to take back', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a'),
      verb: 'pasted',
    })

    expect(showToast.dismiss).not.toHaveBeenCalled()
  })

  it('deselects the removed tickets and leaves the saved ones selected', () => {
    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a', 'temp-c'),
      verb: 'pasted',
    })

    expect([...useSelectionStore.getState().selectedTicketIds].sort()).toEqual(['temp-a', 'temp-c'])
  })

  it('closes the drawer when it shows a removed ticket', () => {
    useUIStore.setState({ activeTicketId: 'temp-b' })

    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a'),
      verb: 'pasted',
    })

    expect(useUIStore.getState().activeTicketId).toBeNull()
  })

  it('leaves the drawer open when it shows a saved ticket', () => {
    useUIStore.setState({ activeTicketId: 'temp-a' })

    discardFailedCreates({
      projectId: PROJECT_ID,
      optimisticIds: OPTIMISTIC_IDS,
      serverTickets: savedOnly('temp-a'),
      verb: 'pasted',
    })

    expect(useUIStore.getState().activeTicketId).toBe('temp-a')
  })
})
