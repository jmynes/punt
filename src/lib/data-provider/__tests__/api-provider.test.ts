import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setUnauthorizedListener } from '@/lib/base-path'
import { APIDataProvider } from '../api-provider'
import { TicketBatchError } from '../types'

// withBasePath is kept real (NEXT_PUBLIC_BASE_PATH is empty in tests, so it
// returns the path unchanged). Only the network boundary is mocked.

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  // mockImplementation (not mockResolvedValue) so every call gets a FRESH
  // Response — a Response body can only be read once.
  fetchMock = vi.fn().mockImplementation(async () => jsonResponse({}))
  vi.stubGlobal('fetch', fetchMock)
})

function lastCall(): [string, RequestInit] {
  const calls = fetchMock.mock.calls
  return calls[calls.length - 1] as [string, RequestInit]
}

describe('APIDataProvider.fetchJson (via getProjects)', () => {
  it('sends a JSON Content-Type header', async () => {
    await new APIDataProvider().getProjects()
    const [, init] = lastCall()
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
  })

  it('includes the X-Tab-Id header when a tabId is set', async () => {
    await new APIDataProvider('tab-9').getProjects()
    const [, init] = lastCall()
    expect((init.headers as Record<string, string>)['X-Tab-Id']).toBe('tab-9')
  })

  it('omits X-Tab-Id when no tabId is provided', async () => {
    await new APIDataProvider().getProjects()
    const [, init] = lastCall()
    expect((init.headers as Record<string, string>)['X-Tab-Id']).toBeUndefined()
  })

  it('returns the parsed JSON body on success', async () => {
    fetchMock.mockResolvedValue(jsonResponse([{ id: 'p1' }]))
    const result = await new APIDataProvider().getProjects()
    expect(result).toEqual([{ id: 'p1' }])
  })

  it('throws the server-provided error message on a non-ok response', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Nope' }, 400))
    await expect(new APIDataProvider().getProjects()).rejects.toThrow('Nope')
  })

  it('falls back to "Request failed" when the error body is not JSON', async () => {
    fetchMock.mockImplementation(async () => new Response('boom', { status: 503 }))
    await expect(new APIDataProvider().getProjects()).rejects.toThrow('Request failed')
  })

  it('throws an HTTP <status> error when the error body has no error field', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({}, 503))
    await expect(new APIDataProvider().getProjects()).rejects.toThrow('HTTP 503')
  })
})

describe('APIDataProvider rejected session', () => {
  it('reports a 401 to the unauthorized listener (same path as apiFetch)', async () => {
    const listener = vi.fn()
    setUnauthorizedListener(listener)
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'Unauthorized' }, 401))
    try {
      await expect(new APIDataProvider().getProjects()).rejects.toThrow('Unauthorized')
      expect(listener).toHaveBeenCalledWith('/api/projects')
    } finally {
      setUnauthorizedListener(null)
    }
  })
})

describe('APIDataProvider error-swallowing reads', () => {
  it('getProject returns null when the request fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'x' }, 404))
    expect(await new APIDataProvider().getProject('p1')).toBeNull()
  })

  it('getTicket returns null when the request fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'x' }, 404))
    expect(await new APIDataProvider().getTicket('p1', 't1')).toBeNull()
  })

  it('getActiveSprint returns null when the request fails', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'x' }, 404))
    expect(await new APIDataProvider().getActiveSprint('p1')).toBeNull()
  })
})

describe('APIDataProvider special-logic methods', () => {
  it('searchTickets builds query params with q and limit', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await new APIDataProvider().searchTickets('p1', { query: 'bug', limit: 25 })
    const [url] = lastCall()
    expect(url).toContain('/api/projects/p1/tickets/search?')
    expect(url).toContain('q=bug')
    expect(url).toContain('limit=25')
  })

  it('searchTickets omits limit when not provided', async () => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await new APIDataProvider().searchTickets('p1', { query: 'bug' })
    const [url] = lastCall()
    expect(url).toContain('q=bug')
    expect(url).not.toContain('limit=')
  })

  it('completeSprint maps the incomplete action and passes the carryover target', async () => {
    await new APIDataProvider().completeSprint('p1', 's1', {
      incompleteAction: 'carryover',
      carryOverToSprintId: 's2',
    })
    const [url, init] = lastCall()
    expect(url).toContain('/api/projects/p1/sprints/s1/complete')
    expect(JSON.parse(init.body as string)).toEqual({
      action: 'close_to_next',
      targetSprintId: 's2',
    })
  })

  it('completeSprint falls back to close_to_backlog for an unknown action', async () => {
    await new APIDataProvider().completeSprint('p1', 's1', {
      incompleteAction: 'bogus' as never,
    })
    const [, init] = lastCall()
    expect(JSON.parse(init.body as string).action).toBe('close_to_backlog')
  })

  it('getBurndownData appends ?unit=tickets only for the tickets unit', async () => {
    const p = new APIDataProvider()
    await p.getBurndownData('p1', 's1', 'tickets')
    expect(lastCall()[0]).toContain('?unit=tickets')
    await p.getBurndownData('p1', 's1', 'points')
    expect(lastCall()[0]).not.toContain('unit=')
  })

  it('getProjectMembers unwraps the user from each membership row', async () => {
    fetchMock.mockResolvedValue(jsonResponse([{ user: { id: 'u1' } }, { user: { id: 'u2' } }]))
    const members = await new APIDataProvider().getProjectMembers('p1')
    expect(members).toEqual([{ id: 'u1' }, { id: 'u2' }])
  })

  it('deleteProject sends the reauth payload when provided', async () => {
    await new APIDataProvider().deleteProject('p1', { confirmPassword: 'pw' })
    const [, init] = lastCall()
    expect(init.method).toBe('DELETE')
    expect(JSON.parse(init.body as string)).toEqual({ confirmPassword: 'pw' })
  })

  it('deleteProject omits a body when no reauth is provided', async () => {
    await new APIDataProvider().deleteProject('p1')
    const [, init] = lastCall()
    expect(init.method).toBe('DELETE')
    expect(init.body).toBeUndefined()
  })

  it('moveTicket delegates to updateTicket (PATCH on the ticket)', async () => {
    await new APIDataProvider().moveTicket('p1', 't1', { columnId: 'c2', order: 3 })
    const [url, init] = lastCall()
    expect(url).toContain('/api/projects/p1/tickets/t1')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body as string)).toEqual({ columnId: 'c2', order: 3 })
  })
})

describe('APIDataProvider URL/method/body contract', () => {
  const P = 'p1'
  type Case = {
    name: string
    run: (p: APIDataProvider) => Promise<unknown>
    url: string
    method?: string
    body?: unknown
  }
  const cases: Case[] = [
    { name: 'getProjects', run: (p) => p.getProjects(), url: '/api/projects' },
    {
      name: 'createProject',
      run: (p) => p.createProject({ name: 'X', key: 'X' } as never),
      url: '/api/projects',
      method: 'POST',
      body: { name: 'X', key: 'X' },
    },
    {
      name: 'updateProject',
      run: (p) => p.updateProject(P, { name: 'Y' } as never),
      url: '/api/projects/p1',
      method: 'PATCH',
      body: { name: 'Y' },
    },
    {
      name: 'getColumnsWithTickets',
      run: (p) => p.getColumnsWithTickets(P),
      url: '/api/projects/p1/columns',
    },
    { name: 'getTickets', run: (p) => p.getTickets(P), url: '/api/projects/p1/tickets' },
    {
      name: 'createTicket',
      run: (p) => p.createTicket(P, { title: 'T' } as never),
      url: '/api/projects/p1/tickets',
      method: 'POST',
      body: { title: 'T' },
    },
    {
      name: 'updateTicket',
      run: (p) => p.updateTicket(P, 't1', { title: 'T2' } as never),
      url: '/api/projects/p1/tickets/t1',
      method: 'PATCH',
      body: { title: 'T2' },
    },
    {
      name: 'deleteTicket',
      run: (p) => p.deleteTicket(P, 't1'),
      url: '/api/projects/p1/tickets/t1',
      method: 'DELETE',
    },
    { name: 'getLabels', run: (p) => p.getLabels(P), url: '/api/projects/p1/labels' },
    {
      name: 'createLabel',
      run: (p) => p.createLabel(P, { name: 'L', color: '#fff' } as never),
      url: '/api/projects/p1/labels',
      method: 'POST',
      body: { name: 'L', color: '#fff' },
    },
    {
      name: 'updateLabel',
      run: (p) => p.updateLabel(P, 'l1', { name: 'L2' } as never),
      url: '/api/projects/p1/labels/l1',
      method: 'PATCH',
      body: { name: 'L2' },
    },
    {
      name: 'deleteLabel',
      run: (p) => p.deleteLabel(P, 'l1'),
      url: '/api/projects/p1/labels/l1',
      method: 'DELETE',
    },
    { name: 'getSprints', run: (p) => p.getSprints(P), url: '/api/projects/p1/sprints' },
    {
      name: 'createSprint',
      run: (p) => p.createSprint(P, { name: 'S' } as never),
      url: '/api/projects/p1/sprints',
      method: 'POST',
      body: { name: 'S' },
    },
    {
      name: 'updateSprint',
      run: (p) => p.updateSprint(P, 's1', { name: 'S2' } as never),
      url: '/api/projects/p1/sprints/s1',
      method: 'PATCH',
      body: { name: 'S2' },
    },
    {
      name: 'deleteSprint',
      run: (p) => p.deleteSprint(P, 's1'),
      url: '/api/projects/p1/sprints/s1',
      method: 'DELETE',
    },
    {
      name: 'startSprint',
      run: (p) => p.startSprint(P, 's1', {} as never),
      url: '/api/projects/p1/sprints/s1/start',
      method: 'POST',
    },
    {
      name: 'extendSprint',
      run: (p) => p.extendSprint(P, 's1', { endDate: 'x' } as never),
      url: '/api/projects/p1/sprints/s1/extend',
      method: 'POST',
      body: { endDate: 'x' },
    },
    {
      name: 'reopenSprint',
      run: (p) => p.reopenSprint(P, 's1'),
      url: '/api/projects/p1/sprints/s1/reopen',
      method: 'POST',
      body: {},
    },
    {
      name: 'getSprintSettings',
      run: (p) => p.getSprintSettings(P),
      url: '/api/projects/p1/sprints/settings',
    },
    {
      name: 'updateSprintSettings',
      run: (p) => p.updateSprintSettings(P, { doneColumnIds: ['c1'] } as never),
      url: '/api/projects/p1/sprints/settings',
      method: 'PATCH',
      body: { doneColumnIds: ['c1'] },
    },
    { name: 'getDashboardStats', run: (p) => p.getDashboardStats(), url: '/api/dashboard/stats' },
    { name: 'getBranding', run: (p) => p.getBranding(), url: '/api/branding' },
  ]

  it.each(cases)('$name hits the right endpoint', async ({ run, url, method, body }) => {
    fetchMock.mockResolvedValue(jsonResponse([]))
    await run(new APIDataProvider())
    const [calledUrl, init] = lastCall()
    expect(calledUrl).toBe(url)
    expect(init.method ?? 'GET').toBe(method ?? 'GET')
    if (body !== undefined) {
      expect(JSON.parse(init.body as string)).toEqual(body)
    }
  })
})

describe('APIDataProvider.getProjectDetail', () => {
  it('reads the project by key and reports a refusal with its status', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ id: 'p1', key: 'PUNT' }))
    expect(await new APIDataProvider().getProjectDetail('PUNT')).toEqual({ id: 'p1', key: 'PUNT' })
    expect(lastCall()[0]).toBe('/api/projects/PUNT')

    fetchMock.mockImplementation(async () => jsonResponse({ error: 'Project not found' }, 404))
    const error = await new APIDataProvider().getProjectDetail('GONE').catch((e) => e)
    expect(error).toMatchObject({ status: 404, message: 'Project not found' })
  })
})

describe('APIDataProvider.createTickets', () => {
  const tickets = [
    { title: 'A', columnId: 'c1' },
    { title: 'B', columnId: 'c1', restore: { id: 't-9', number: 9 } },
  ]

  it('sends every ticket in one request to the batch endpoint', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ tickets: [{ id: 'srv-a' }, { id: 't-9' }] }, 201),
    )

    const created = await new APIDataProvider('tab-3').createTickets('p1', tickets)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = lastCall()
    expect(url).toBe('/api/projects/p1/tickets/batch')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ tickets })
    expect((init.headers as Record<string, string>)['X-Tab-Id']).toBe('tab-3')
    expect(created.tickets.map((t) => t.id)).toEqual(['srv-a', 't-9'])
    expect(created.notes).toEqual([])
  })

  it('asks for copies without former members only when told to, and passes on what was left out', async () => {
    const notes = [{ ticketId: 'srv-a', key: 'PUNT-4', notes: ['without its assignee (left)'] }]
    fetchMock.mockImplementation(async () =>
      jsonResponse({ tickets: [{ id: 'srv-a' }, { id: 't-9' }], notes }, 201),
    )

    const created = await new APIDataProvider().createTickets('p1', tickets, {
      dropFormerMembers: true,
    })

    expect(JSON.parse(lastCall()[1].body as string)).toEqual({ tickets, dropFormerMembers: true })
    expect(created.notes).toEqual(notes)
  })

  it('throws the server message with the position of the ticket that was refused', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ error: 'Assignee must be a project member', index: 1 }, 400),
    )

    const error = await new APIDataProvider().createTickets('p1', tickets).catch((e) => e)

    expect(error).toBeInstanceOf(TicketBatchError)
    expect(error.message).toBe('Assignee must be a project member')
    expect(error.index).toBe(1)
  })

  it('throws without a position when the server names no ticket', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({ error: 'PUNT-9 cannot be restored: its number is in use' }, 409),
    )

    const error = await new APIDataProvider().createTickets('p1', tickets).catch((e) => e)

    expect(error).toBeInstanceOf(TicketBatchError)
    expect(error.message).toContain('PUNT-9 cannot be restored')
    expect(error.index).toBeUndefined()
  })

  it('throws when the answer does not have one ticket per ticket sent', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ tickets: [{ id: 'srv-a' }] }, 201))

    await expect(new APIDataProvider().createTickets('p1', tickets)).rejects.toThrow(
      TicketBatchError,
    )
  })

  it('reports a 401 to the unauthorized listener', async () => {
    const listener = vi.fn()
    setUnauthorizedListener(listener)
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'Unauthorized' }, 401))
    try {
      await expect(new APIDataProvider().createTickets('p1', tickets)).rejects.toThrow(
        'Unauthorized',
      )
      expect(listener).toHaveBeenCalled()
    } finally {
      setUnauthorizedListener(null)
    }
  })
})

describe('APIDataProvider.deleteTicket', () => {
  it('returns the undo token the server answered the delete with', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ success: true, undoToken: 'signed' }))

    expect(await new APIDataProvider().deleteTicket('p1', 't1')).toEqual({ undoToken: 'signed' })
  })

  it('returns no token when the server sent none', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ success: true, undoToken: null }))
    expect(await new APIDataProvider().deleteTicket('p1', 't1')).toEqual({ undoToken: null })

    fetchMock.mockImplementation(async () => jsonResponse({ success: true }))
    expect(await new APIDataProvider().deleteTicket('p1', 't1')).toEqual({ undoToken: null })
  })
})

describe('APIDataProvider.restoreTickets', () => {
  const restored = [{ id: 't1', number: 4 }]

  it('posts the undo tokens, and nothing else, to the restore endpoint', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ tickets: restored, notes: [] }))

    const result = await new APIDataProvider('tab-3').restoreTickets('p1', ['token-1'])

    const [url, init] = lastCall()
    expect(url).toBe('/api/projects/p1/tickets/restore')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['X-Tab-Id']).toBe('tab-3')
    expect(JSON.parse(init.body as string)).toEqual({ undoTokens: ['token-1'] })
    expect(result).toEqual({ tickets: restored, notes: [], alreadyRestored: [] })
  })

  it('passes on a repeated restore as the success it is, naming what was already back', async () => {
    // The first request restored the ticket and its answer was lost; the
    // server answers the second with the ticket and says so
    fetchMock.mockImplementation(async () =>
      jsonResponse({ tickets: restored, notes: [], alreadyRestored: ['t1'] }),
    )

    const result = await new APIDataProvider().restoreTickets('p1', ['token-1'])

    expect(result).toEqual({ tickets: restored, notes: [], alreadyRestored: ['t1'] })
  })

  it('passes on what the server left out of a restored ticket', async () => {
    const notes = [{ ticketId: 't1', key: 'PUNT-4', notes: ['without label "x" (deleted)'] }]
    fetchMock.mockImplementation(async () => jsonResponse({ tickets: restored, notes }))

    expect((await new APIDataProvider().restoreTickets('p1', ['token-1'])).notes).toEqual(notes)
  })

  it.each([
    [400, 'This undo is not valid'],
    [403, 'Forbidden: this undo belongs to another user'],
    [409, 'PUNT-4 cannot be restored: its number is in use by another ticket'],
    [410, 'This undo has expired'],
    [410, 'This undo has already been used'],
  ])('reports a refusal (%i) as final: asking again cannot help', async (status, message) => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: message }, status))

    const error = await new APIDataProvider().restoreTickets('p1', ['token-1']).catch((e) => e)

    expect(error).toBeInstanceOf(TicketBatchError)
    expect(error).toMatchObject({ message, status, retriable: false })
  })

  it('reports a server failure and an unreachable server as worth trying again', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'Internal server error' }, 500))
    const failed = await new APIDataProvider().restoreTickets('p1', ['token-1']).catch((e) => e)

    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    const unreachable = await new APIDataProvider()
      .restoreTickets('p1', ['token-1'])
      .catch((e) => e)

    expect(failed).toMatchObject({ status: 500, retriable: true })
    expect(unreachable).toBeInstanceOf(TicketBatchError)
    expect(unreachable).toMatchObject({ message: 'Failed to fetch', retriable: true })
  })

  it('refuses an answer that does not hold one ticket per token', async () => {
    fetchMock.mockImplementation(async () => jsonResponse({ tickets: [] }))

    await expect(new APIDataProvider().restoreTickets('p1', ['token-1'])).rejects.toThrow(
      TicketBatchError,
    )
  })
})

/**
 * Moving several tickets is done by the actions in
 * `src/lib/actions/ticket-actions.ts`, which read the batch route's answer
 * (`{ tickets, _activity }`). The provider had a `moveTickets` of its own
 * that nobody called and that typed the same answer as a plain array
 * (PUNT-462): one way to do it, not two that disagree.
 */
describe('bulk moves', () => {
  it('are not offered by the provider', () => {
    expect('moveTickets' in new APIDataProvider()).toBe(false)
  })
})
