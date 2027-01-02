import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockTicket } from '@/__tests__/utils/mocks'
import { DEMO_USER_SUMMARY } from '@/lib/demo/demo-data'
import { demoStorage } from '@/lib/demo/demo-storage'
import { DemoDataProvider } from '../demo-provider'

vi.mock('@/lib/demo/demo-storage', () => ({
  demoStorage: {
    initialize: vi.fn(),
    getProjects: vi.fn(() => []),
    getProject: vi.fn(),
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: vi.fn(),
    getColumnsWithTickets: vi.fn(() => []),
    getColumns: vi.fn(() => []),
    getTickets: vi.fn(() => []),
    getTicket: vi.fn(),
    createTicket: vi.fn((_pid, _col, data) => data),
    updateTicket: vi.fn(),
    setTicketPlace: vi.fn(),
    deleteTicket: vi.fn(),
    restoreTicket: vi.fn(),
    getLabels: vi.fn(() => []),
    createLabel: vi.fn(),
    updateLabel: vi.fn(),
    deleteLabel: vi.fn(),
    getSprints: vi.fn(() => []),
    getMembers: vi.fn(() => []),
    getActiveSprint: vi.fn(),
    createSprint: vi.fn(),
    updateSprint: vi.fn(),
    deleteSprint: vi.fn(),
  },
}))

const store = vi.mocked(demoStorage)

beforeEach(() => {
  vi.clearAllMocks()
  // re-apply default return values cleared by clearAllMocks
  store.getProjects.mockReturnValue([])
  store.getColumns.mockReturnValue([])
  store.getColumnsWithTickets.mockReturnValue([])
  store.getTickets.mockReturnValue([])
  store.getLabels.mockReturnValue([])
  store.getSprints.mockReturnValue([])
  store.createTicket.mockImplementation((_pid, _col, data) => data as never)
})

describe('DemoDataProvider construction', () => {
  it('initializes demo storage', () => {
    new DemoDataProvider()
    expect(store.initialize).toHaveBeenCalled()
  })
})

describe('getProject', () => {
  it('returns the project with an owner role when found', async () => {
    store.getProject.mockReturnValue({ id: 'p1', name: 'P' } as never)
    const result = await new DemoDataProvider().getProject('p1')
    expect(result).toMatchObject({ id: 'p1', role: 'owner' })
  })

  it('returns null when the project is missing', async () => {
    store.getProject.mockReturnValue(undefined as never)
    expect(await new DemoDataProvider().getProject('p1')).toBeNull()
  })
})

describe('getProjectDetail', () => {
  const projects = [
    { id: 'demo-project-1', name: 'First', key: 'ONE', color: '#111111', role: 'owner' },
    {
      id: 'demo-project-2',
      name: 'Second',
      key: 'TWO',
      color: '#222222',
      role: 'owner',
      description: 'The second one',
    },
  ]

  beforeEach(() => {
    store.getProjects.mockReturnValue(projects as never)
    store.getTickets.mockReturnValue([createMockTicket(), createMockTicket()])
    store.getMembers.mockReturnValue([
      { userId: 'u1' },
      { userId: 'u2' },
      { userId: 'u3' },
    ] as never)
  })

  it('finds the project by its key, the way pages name it, and answers what the API would', async () => {
    const detail = await new DemoDataProvider().getProjectDetail('TWO')

    expect(detail).toEqual({
      id: 'demo-project-2',
      name: 'Second',
      key: 'TWO',
      color: '#222222',
      description: 'The second one',
      role: 'owner',
      showAddColumnButton: null,
      effectiveShowAddColumnButton: true,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      _count: { tickets: 2, members: 3 },
    })
    expect(store.getTickets).toHaveBeenCalledWith('demo-project-2')
  })

  it('finds it by id as well, and by a key in another case', async () => {
    const provider = new DemoDataProvider()

    expect((await provider.getProjectDetail('demo-project-1')).key).toBe('ONE')
    expect((await provider.getProjectDetail('one')).id).toBe('demo-project-1')
  })

  it("uses the project's own choice for the add-column button when it has made one", async () => {
    store.getProjects.mockReturnValue([{ ...projects[0], showAddColumnButton: false }] as never)

    const detail = await new DemoDataProvider().getProjectDetail('ONE')

    expect(detail.showAddColumnButton).toBe(false)
    expect(detail.effectiveShowAddColumnButton).toBe(false)
  })

  it('reports a project that does not exist as the API does: 404', async () => {
    const error = await new DemoDataProvider().getProjectDetail('NOPE').catch((e) => e)

    expect(error).toMatchObject({ status: 404, message: 'Project not found' })
  })
})

describe('not-found errors', () => {
  it('updateProject throws when storage returns nothing', async () => {
    store.updateProject.mockReturnValue(undefined as never)
    await expect(new DemoDataProvider().updateProject('p1', {} as never)).rejects.toThrow(
      'Project not found',
    )
  })

  it('updateTicket throws when storage returns nothing', async () => {
    store.updateTicket.mockReturnValue(undefined as never)
    await expect(new DemoDataProvider().updateTicket('p1', 't1', {} as never)).rejects.toThrow(
      'Ticket not found',
    )
  })

  it('updateLabel throws when storage returns nothing', async () => {
    store.updateLabel.mockReturnValue(undefined as never)
    await expect(new DemoDataProvider().updateLabel('p1', 'l1', {} as never)).rejects.toThrow(
      'Label not found',
    )
  })

  it('updateSprint throws when storage returns nothing', async () => {
    store.updateSprint.mockReturnValue(undefined as never)
    await expect(new DemoDataProvider().updateSprint('p1', 's1', {} as never)).rejects.toThrow(
      'Sprint not found',
    )
  })
})

describe('searchTickets', () => {
  const provider = () => new DemoDataProvider()

  it('returns an empty array for a blank query', async () => {
    expect(await provider().searchTickets('p1', { query: '   ' })).toEqual([])
  })

  it('matches by title (case-insensitive)', async () => {
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', title: 'Fix the Login bug', number: 1 }),
      createMockTicket({ id: 't2', title: 'Unrelated', number: 2 }),
    ])
    const result = await provider().searchTickets('p1', { query: 'login' })
    expect(result.map((t) => t.id)).toEqual(['t1'])
  })

  it('matches by description', async () => {
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', title: 'A', description: 'mentions widget', number: 1 }),
    ])
    const result = await provider().searchTickets('p1', { query: 'widget' })
    expect(result.map((t) => t.id)).toEqual(['t1'])
  })

  it('matches a bare ticket number (requires the project to resolve the key)', async () => {
    store.getProjects.mockReturnValue([{ id: 'p1', key: 'PUNT' }] as never)
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', title: 'A', number: 42 }),
      createMockTicket({ id: 't2', title: 'B', number: 7 }),
    ])
    const result = await provider().searchTickets('p1', { query: '42' })
    expect(result.map((t) => t.id)).toEqual(['t1'])
  })

  it('matches a PROJECT-N key pattern', async () => {
    store.getProjects.mockReturnValue([{ id: 'p1', key: 'PUNT' }] as never)
    store.getTickets.mockReturnValue([createMockTicket({ id: 't1', title: 'A', number: 99 })])
    const result = await provider().searchTickets('p1', { query: 'PUNT-99' })
    expect(result.map((t) => t.id)).toEqual(['t1'])
  })

  it('respects the limit', async () => {
    store.getTickets.mockReturnValue(
      Array.from({ length: 5 }, (_, i) =>
        createMockTicket({ id: `t${i}`, title: `match ${i}`, number: i }),
      ),
    )
    const result = await provider().searchTickets('p1', { query: 'match', limit: 2 })
    expect(result).toHaveLength(2)
  })
})

describe('createTicket resolves relations', () => {
  it('resolves labels, sprint, and assignee from ids and defaults the creator', async () => {
    store.getLabels.mockReturnValue([
      { id: 'l1', name: 'bug', color: '#f00' },
      { id: 'l2', name: 'ui', color: '#0f0' },
    ] as never)
    store.getSprints.mockReturnValue([{ id: 's1', name: 'S1' }] as never)

    await new DemoDataProvider().createTicket('p1', {
      columnId: 'c1',
      title: 'T',
      labelIds: ['l1'],
      sprintId: 's1',
      assigneeId: DEMO_USER_SUMMARY.id,
    } as never)

    const passed = store.createTicket.mock.calls[0][2] as Record<string, unknown>
    expect((passed.labels as Array<{ id: string }>).map((l) => l.id)).toEqual(['l1'])
    expect((passed.sprint as { id: string }).id).toBe('s1')
    expect((passed.assignee as { id: string }).id).toBe(DEMO_USER_SUMMARY.id)
    expect((passed.creator as { id: string }).id).toBe(DEMO_USER_SUMMARY.id)
  })
})

describe('updateTicket maps inputs', () => {
  beforeEach(() => {
    store.getTicket.mockReturnValue(createMockTicket({ id: 't1' }))
    store.updateTicket.mockImplementation(
      (_p, _t, updates) => ({ ...createMockTicket({ id: 't1' }), ...updates }) as never,
    )
  })

  it('refuses a ticket that does not exist', async () => {
    store.getTicket.mockReturnValue(null)
    await expect(
      new DemoDataProvider().updateTicket('p1', 'gone', { priority: 'high' }),
    ).rejects.toThrow('Ticket not found')
    expect(store.updateTicket).not.toHaveBeenCalled()
  })

  it('converts resolvedAt strings to Date and clears with null', async () => {
    await new DemoDataProvider().updateTicket('p1', 't1', { resolvedAt: '2024-05-01' } as never)
    expect((store.updateTicket.mock.calls[0][2] as { resolvedAt: Date }).resolvedAt).toBeInstanceOf(
      Date,
    )

    store.updateTicket.mockClear()
    await new DemoDataProvider().updateTicket('p1', 't1', { resolvedAt: null } as never)
    expect((store.updateTicket.mock.calls[0][2] as { resolvedAt: null }).resolvedAt).toBeNull()
  })

  it('clears sprint when sprintId is null', async () => {
    await new DemoDataProvider().updateTicket('p1', 't1', { sprintId: null } as never)
    expect((store.updateTicket.mock.calls[0][2] as { sprint: null }).sprint).toBeNull()
  })
})

describe('moves', () => {
  it('are not offered by the provider: the ticket actions place tickets (PUNT-462)', () => {
    expect('moveTickets' in new DemoDataProvider()).toBe(false)
  })

  it('there is no single-ticket move either: it had no caller (PUNT-466)', () => {
    expect('moveTicket' in new DemoDataProvider()).toBe(false)
  })
})

describe('completeSprint', () => {
  beforeEach(() => {
    store.getSprints.mockReturnValue([{ id: 's1', name: 'S1', status: 'active' }] as never)
    store.updateSprint.mockReturnValue({ id: 's1', status: 'completed' } as never)
  })

  it('throws when the sprint does not exist', async () => {
    store.getSprints.mockReturnValue([])
    await expect(
      new DemoDataProvider().completeSprint('p1', 's1', { incompleteAction: 'keep' }),
    ).rejects.toThrow('Sprint not found')
  })

  it('moves incomplete tickets to the backlog and reports disposition', async () => {
    store.getColumns.mockReturnValue([{ id: 'c1', name: 'To Do' }] as never)
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', sprintId: 's1', columnId: 'c1' }),
    ])

    const result = (await new DemoDataProvider().completeSprint('p1', 's1', {
      incompleteAction: 'backlog',
    })) as unknown as { ticketDisposition: { movedToBacklog: string[] } }

    expect(result.ticketDisposition.movedToBacklog).toEqual(['t1'])
    expect(store.updateTicket).toHaveBeenCalledWith(
      'p1',
      't1',
      expect.objectContaining({ sprintId: null }),
    )
  })

  it('counts tickets in a Done column as completed', async () => {
    store.getColumns.mockReturnValue([{ id: 'c-done', name: 'Done' }] as never)
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', sprintId: 's1', columnId: 'c-done' }),
    ])

    const result = (await new DemoDataProvider().completeSprint('p1', 's1', {
      incompleteAction: 'backlog',
    })) as unknown as { ticketDisposition: { completed: string[] } }

    expect(result.ticketDisposition.completed).toEqual(['t1'])
  })

  it('carries incomplete tickets over to the target sprint', async () => {
    store.getSprints.mockReturnValue([
      { id: 's1', name: 'S1', status: 'active' },
      { id: 's2', name: 'S2', status: 'planning' },
    ] as never)
    store.getColumns.mockReturnValue([{ id: 'c1', name: 'In Progress' }] as never)
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', sprintId: 's1', columnId: 'c1', carriedOverCount: 0 }),
    ])

    const result = (await new DemoDataProvider().completeSprint('p1', 's1', {
      incompleteAction: 'carryover',
      carryOverToSprintId: 's2',
    })) as unknown as { ticketDisposition: { carriedOver: string[] } }

    expect(result.ticketDisposition.carriedOver).toEqual(['t1'])
    expect(store.updateTicket).toHaveBeenCalledWith(
      'p1',
      't1',
      expect.objectContaining({ sprintId: 's2', isCarriedOver: true, carriedFromSprintId: 's1' }),
    )
  })
})

describe('reopenSprint', () => {
  it('throws when the sprint is not completed', async () => {
    store.getSprints.mockReturnValue([{ id: 's1', status: 'active' }] as never)
    await expect(new DemoDataProvider().reopenSprint('p1', 's1')).rejects.toThrow(
      'Can only reopen a completed sprint',
    )
  })

  it('throws when another sprint is already active', async () => {
    store.getSprints.mockReturnValue([{ id: 's1', status: 'completed' }] as never)
    store.getActiveSprint.mockReturnValue({ id: 's2', name: 'Other' } as never)
    await expect(new DemoDataProvider().reopenSprint('p1', 's1')).rejects.toThrow(/already active/)
  })

  it('reactivates a completed sprint when nothing else is active', async () => {
    store.getSprints.mockReturnValue([{ id: 's1', status: 'completed' }] as never)
    store.getActiveSprint.mockReturnValue(undefined as never)
    store.updateSprint.mockReturnValue({ id: 's1', status: 'active' } as never)
    const result = await new DemoDataProvider().reopenSprint('p1', 's1')
    expect(result.status).toBe('active')
  })
})

describe('startSprint', () => {
  it('defaults the end date to two weeks after the start', async () => {
    store.getSprints.mockReturnValue([{ id: 's1', status: 'planning' }] as never)
    store.updateSprint.mockImplementation((_p, _s, data) => ({ id: 's1', ...data }) as never)

    const start = new Date('2024-01-01T00:00:00Z')
    await new DemoDataProvider().startSprint('p1', 's1', { startDate: start } as never)
    const passed = store.updateSprint.mock.calls[0][2] as { startDate: Date; endDate: Date }
    const days = (passed.endDate.getTime() - passed.startDate.getTime()) / (24 * 60 * 60 * 1000)
    expect(days).toBe(14)
  })

  it('throws when the sprint does not exist', async () => {
    store.getSprints.mockReturnValue([])
    await expect(new DemoDataProvider().startSprint('p1', 's1', {} as never)).rejects.toThrow(
      'Sprint not found',
    )
  })
})

describe('getDashboardStats', () => {
  it('categorizes tickets by column name', async () => {
    store.getProjects.mockReturnValue([{ id: 'p1' }] as never)
    store.getColumns.mockReturnValue([
      { id: 'c1', name: 'To Do' },
      { id: 'c2', name: 'In Progress' },
      { id: 'c3', name: 'Done' },
    ] as never)
    store.getTickets.mockReturnValue([
      createMockTicket({ id: 't1', columnId: 'c1' }),
      createMockTicket({ id: 't2', columnId: 'c2' }),
      createMockTicket({ id: 't3', columnId: 'c3' }),
      createMockTicket({ id: 't4', columnId: 'c3' }),
    ])

    const stats = await new DemoDataProvider().getDashboardStats()
    expect(stats).toEqual({ openTickets: 1, inProgress: 1, completed: 2 })
  })
})

describe('static demo-mode responses', () => {
  it('getSprintSettings returns demo defaults', async () => {
    const s = await new DemoDataProvider().getSprintSettings('p1')
    expect(s.defaultSprintDuration).toBe(14)
  })

  it('updateSprintSettings merges provided values', async () => {
    const s = await new DemoDataProvider().updateSprintSettings('p1', {
      defaultSprintDuration: 7,
      doneColumnIds: ['c1'],
    })
    expect(s.defaultSprintDuration).toBe(7)
    expect(s.doneColumnIds).toEqual(['c1'])
  })

  it('getProjectMembers includes the demo user', async () => {
    const members = await new DemoDataProvider().getProjectMembers('p1')
    expect(members.some((m) => m.id === DEMO_USER_SUMMARY.id)).toBe(true)
  })

  it('getBranding returns the PUNT defaults', async () => {
    expect((await new DemoDataProvider().getBranding()).appName).toBe('PUNT')
  })

  it('getBurndownData returns an empty points series', async () => {
    const d = await new DemoDataProvider().getBurndownData('p1', 's1')
    expect(d.unit).toBe('points')
    expect(d.dataPoints).toEqual([])
  })
})

describe('delegations to demoStorage', () => {
  it('passes through simple reads and writes', async () => {
    const p = new DemoDataProvider()
    await p.getProjects()
    await p.createProject({ name: 'X' } as never)
    await p.deleteProject('p1')
    await p.getColumnsWithTickets('p1')
    await p.getTickets('p1')
    await p.getTicket('p1', 't1')
    await p.deleteTicket('p1', 't1')
    await p.getLabels('p1')
    await p.createLabel('p1', { name: 'L', color: '#fff' } as never)
    await p.deleteLabel('p1', 'l1')
    await p.getSprints('p1')
    await p.getActiveSprint('p1')
    await p.createSprint('p1', { name: 'S' } as never)
    await p.deleteSprint('p1', 's1')

    expect(store.getProjects).toHaveBeenCalled()
    expect(store.createProject).toHaveBeenCalledWith({ name: 'X' })
    expect(store.deleteProject).toHaveBeenCalledWith('p1')
    expect(store.getColumnsWithTickets).toHaveBeenCalledWith('p1')
    expect(store.deleteTicket).toHaveBeenCalledWith('p1', 't1')
    expect(store.createLabel).toHaveBeenCalledWith('p1', { name: 'L', color: '#fff' })
    expect(store.deleteSprint).toHaveBeenCalledWith('p1', 's1')
  })
})

describe('createTickets', () => {
  it('creates the tickets one after the other and returns them in request order', async () => {
    const created = await new DemoDataProvider().createTickets('p1', [
      { title: 'A', columnId: 'c1' },
      { title: 'B', columnId: 'c2' },
    ])

    expect(created.tickets.map((t) => t.title)).toEqual(['A', 'B'])
    expect(created.notes).toEqual([])
    expect(store.createTicket.mock.calls.map((call) => call[1])).toEqual(['c1', 'c2'])
  })

  it('creates new tickets only: it passes storage no id or number', async () => {
    await new DemoDataProvider().createTickets('p1', [{ title: 'A', columnId: 'c1' }])

    expect(store.createTicket.mock.calls[0]).toHaveLength(3)
    expect(store.createTicket.mock.calls[0][2]).not.toHaveProperty('id')
    expect(store.createTicket.mock.calls[0][2]).not.toHaveProperty('number')
  })
})

describe('deleteTicket and restoreTickets', () => {
  const deleted = createMockTicket({ id: 'demo-ticket-7', number: 7, title: 'Deleted' })

  beforeEach(() => {
    store.deleteTicket.mockReturnValue(deleted)
    store.getProject.mockReturnValue({ id: 'p1', key: 'DEMO' } as never)
    store.restoreTicket.mockImplementation((_pid, ticket) => ({ ticket, notes: [] }))
  })

  it('answers a delete with an undo token, and with none when nothing was deleted', async () => {
    const provider = new DemoDataProvider()

    const { undoToken } = await provider.deleteTicket('p1', 'demo-ticket-7')
    expect(undoToken).toEqual(expect.any(String))
    expect(store.deleteTicket).toHaveBeenCalledWith('p1', 'demo-ticket-7')

    store.deleteTicket.mockReturnValue(null)
    expect(await provider.deleteTicket('p1', 'gone')).toEqual({ undoToken: null })
  })

  it('restores the deleted ticket from its token', async () => {
    const provider = new DemoDataProvider()
    const { undoToken } = await provider.deleteTicket('p1', 'demo-ticket-7')

    const restored = await provider.restoreTickets('p1', [undoToken as string])

    expect(store.restoreTicket).toHaveBeenCalledWith('p1', deleted)
    expect(restored).toEqual({ tickets: [deleted], notes: [], alreadyRestored: [] })
  })

  it('reports what a ticket was restored without', async () => {
    store.restoreTicket.mockImplementation((_pid, ticket) => ({
      ticket,
      notes: ['without label "gone" (deleted)'],
    }))
    const provider = new DemoDataProvider()
    const { undoToken } = await provider.deleteTicket('p1', 'demo-ticket-7')

    const restored = await provider.restoreTickets('p1', [undoToken as string])

    expect(restored.notes).toEqual([
      { ticketId: 'demo-ticket-7', key: 'DEMO-7', notes: ['without label "gone" (deleted)'] },
    ])
  })

  it('refuses a token it did not issue, one of another project, and one already used', async () => {
    const provider = new DemoDataProvider()
    const { undoToken } = await provider.deleteTicket('p1', 'demo-ticket-7')

    await expect(provider.restoreTickets('p1', ['made-up'])).rejects.toMatchObject({
      status: 400,
      retriable: false,
    })
    await expect(provider.restoreTickets('p2', [undoToken as string])).rejects.toMatchObject({
      status: 400,
    })
    expect(store.restoreTicket).not.toHaveBeenCalled()

    await provider.restoreTickets('p1', [undoToken as string])
    await expect(provider.restoreTickets('p1', [undoToken as string])).rejects.toMatchObject({
      status: 400,
    })
    expect(store.restoreTicket).toHaveBeenCalledTimes(1)
  })

  describe('position of the restored ticket', () => {
    const above = createMockTicket({ id: 'above', number: 1, order: 0 })
    const below = createMockTicket({ id: 'below', number: 2, order: 2 })
    const last = createMockTicket({ id: 'last', number: 3, order: 3 })
    const ticket = { ...deleted, order: 1 }

    /** Delete the ticket from between `above` and `below`. */
    async function deleteFromTheMiddle(provider: DemoDataProvider) {
      store.getTickets.mockReturnValue([above, ticket, below, last])
      store.deleteTicket.mockReturnValue(ticket)
      const { undoToken } = await provider.deleteTicket('p1', 'demo-ticket-7')
      return undoToken as string
    }
    /** What the storage holds when the restore starts, and once the ticket is back. */
    function storageHolds(others: (typeof above)[]) {
      store.getTickets.mockReset()
      store.getTickets.mockReturnValueOnce(others).mockReturnValue([...others, ticket])
    }

    it('leaves every other ticket alone when the ticket is back where it was', async () => {
      const provider = new DemoDataProvider()
      const undoToken = await deleteFromTheMiddle(provider)
      storageHolds([above, below, last])

      await provider.restoreTickets('p1', [undoToken])

      expect(store.updateTicket).not.toHaveBeenCalled()
    })

    it('goes back below the ticket it was below when tickets were moved meanwhile', async () => {
      const provider = new DemoDataProvider()
      const undoToken = await deleteFromTheMiddle(provider)
      // `last` was sent to the top: last, above, below
      storageHolds([
        { ...last, order: 0 },
        { ...above, order: 1 },
        { ...below, order: 2 },
      ])

      await provider.restoreTickets('p1', [undoToken])

      // last, above, the ticket, below: only the two that change rank are
      // written, and as places. A ticket another one moved past was not
      // edited: its `updatedAt` must stay (`updateTicket` would set it)
      expect(store.setTicketPlace.mock.calls).toEqual([
        ['p1', 'demo-ticket-7', { columnId: ticket.columnId, order: 2 }],
        ['p1', 'below', { columnId: below.columnId, order: 3 }],
      ])
      expect(store.updateTicket).not.toHaveBeenCalled()
    })
  })

  it('restores nothing when the id or number of one ticket is in use', async () => {
    const other = createMockTicket({ id: 'demo-ticket-8', number: 8 })
    const provider = new DemoDataProvider()
    const first = await provider.deleteTicket('p1', 'demo-ticket-7')
    store.deleteTicket.mockReturnValue(other)
    const second = await provider.deleteTicket('p1', 'demo-ticket-8')
    store.getTickets.mockReturnValue([createMockTicket({ id: 'someone-else', number: 8 })])

    await expect(
      provider.restoreTickets('p1', [first.undoToken as string, second.undoToken as string]),
    ).rejects.toMatchObject({
      message: 'DEMO-8 cannot be restored: its number is in use or the ticket still exists',
      status: 409,
      retriable: false,
    })

    expect(store.restoreTicket).not.toHaveBeenCalled()
  })
})
