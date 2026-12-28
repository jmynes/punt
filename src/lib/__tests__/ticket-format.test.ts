import { beforeEach, describe, expect, it } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { useProjectsStore } from '@/stores/projects-store'
import type { ColumnWithTickets } from '@/types'
import { formatTicketId, formatTicketIds, formatTicketKey } from '../ticket-format'

beforeEach(() => {
  useProjectsStore.setState({
    projects: [{ id: 'p1', key: 'PUNT', name: 'Punt', color: '#000', role: 'owner' }],
  })
})

describe('formatTicketId', () => {
  it('formats as PROJECTKEY-NUMBER when the project is known', () => {
    const ticket = createMockTicket({ id: 't1', projectId: 'p1', number: 42 })
    expect(formatTicketId(ticket)).toBe('PUNT-42')
  })

  it('falls back to TICKET when the project is unknown', () => {
    const ticket = createMockTicket({ id: 't1', projectId: 'unknown', number: 7 })
    expect(formatTicketId(ticket)).toBe('TICKET-7')
  })
})

describe('a ticket the server has not saved yet', () => {
  // Its number is a guess (highest on the board + 1). Numbers are never
  // reused, so the server can assign a higher one: the guess is not shown.
  it('shows a placeholder instead of the guessed number of a ticket being created', () => {
    const ticket = createMockTicket({ id: 'temp-1766000000000', projectId: 'p1', number: 12 })
    expect(formatTicketId(ticket)).toBe('PUNT-…')
    expect(formatTicketKey('PUNT', ticket)).toBe('PUNT-…')
  })

  it('shows a placeholder for a pasted ticket that is being saved', () => {
    const ticket = createMockTicket({
      id: 'ticket-1766000000000-ab12cd3',
      projectId: 'p1',
      number: 13,
    })
    expect(formatTicketId(ticket)).toBe('PUNT-…')
  })

  it('shows the number once the ticket has its real id', () => {
    const saved = createMockTicket({
      id: 'cmy73v2xr0000twe0niya1vvj',
      projectId: 'p1',
      number: 460,
    })
    expect(formatTicketKey('PUNT', saved)).toBe('PUNT-460')
    expect(formatTicketId(saved)).toBe('PUNT-460')
    // Demo-mode ids are real ids too
    expect(formatTicketKey('PUNT', { id: 'demo-ticket-1766000000000', number: 4 })).toBe('PUNT-4')
  })
})

describe('formatTicketIds', () => {
  it('maps known ids to formatted keys and leaves unknown ids as-is', () => {
    const t1 = createMockTicket({ id: 't1', projectId: 'p1', number: 1 })
    const t2 = createMockTicket({ id: 't2', projectId: 'p1', number: 2 })
    const columns: ColumnWithTickets[] = [
      { id: 'c1', name: 'To Do', order: 0, projectId: 'p1', tickets: [t1, t2] },
    ]
    expect(formatTicketIds(columns, ['t1', 't2', 'missing'])).toEqual([
      'PUNT-1',
      'PUNT-2',
      'missing',
    ])
  })
})
