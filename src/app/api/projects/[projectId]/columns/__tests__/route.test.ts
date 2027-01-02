import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireAuth, requirePermission, requireProjectByKey } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { placeTickets } from '@/lib/ticket-positions'
import { DELETE, PATCH } from '../[columnId]/route'
import { POST as REORDER } from '../reorder/route'
import { POST } from '../route'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(),
  requireProjectByKey: vi.fn(),
  requireMembership: vi.fn(),
  requirePermission: vi.fn(),
}))
vi.mock('@/lib/db', () => ({
  db: {
    column: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      count: vi.fn(),
    },
    ticket: { updateMany: vi.fn(), findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}))
vi.mock('@/lib/ticket-positions', () => ({ placeTickets: vi.fn() }))
vi.mock('@/lib/events', () => ({
  projectEvents: { emitColumnEvent: vi.fn() },
}))

const mEmit = vi.mocked(projectEvents.emitColumnEvent)
const column = { id: 'col-9', name: 'QA', icon: null, color: null, order: 4, projectId: 'p1' }

const projectParams = { params: Promise.resolve({ projectId: 'PUNT' }) }
const columnParams = { params: Promise.resolve({ projectId: 'PUNT', columnId: 'col-9' }) }

function request(url: string, method: string, body?: unknown, tabId: string | null = 'tab-a') {
  return new Request(`http://localhost${url}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(tabId && { 'X-Tab-Id': tabId }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({ id: 'u1' } as never)
  vi.mocked(requireProjectByKey).mockResolvedValue('p1' as never)
  vi.mocked(requirePermission).mockResolvedValue(undefined as never)
  vi.mocked(db.$transaction).mockImplementation((async (arg: unknown) =>
    typeof arg === 'function' ? arg(db) : Promise.all(arg as Promise<unknown>[])) as never)
})

describe('column routes emit real-time events', () => {
  it('POST /columns emits column.created with the originating tab id', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue({ order: 3 } as never)
    vi.mocked(db.column.create).mockResolvedValue(column as never)

    const res = await POST(
      request('/api/projects/PUNT/columns', 'POST', { name: 'QA' }),
      projectParams,
    )

    expect(res.status).toBe(201)
    expect(mEmit).toHaveBeenCalledTimes(1)
    expect(mEmit).toHaveBeenCalledWith({
      type: 'column.created',
      projectId: 'p1',
      columnId: 'col-9',
      userId: 'u1',
      tabId: 'tab-a',
      timestamp: expect.any(Number),
    })
  })

  it('omits tabId when the request carries no X-Tab-Id (e.g. MCP)', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue(null as never)
    vi.mocked(db.column.create).mockResolvedValue(column as never)

    await POST(request('/api/projects/PUNT/columns', 'POST', { name: 'QA' }, null), projectParams)

    expect(mEmit.mock.calls[0][0].tabId).toBeUndefined()
  })

  it('does not emit when creation is rejected', async () => {
    const res = await POST(
      request('/api/projects/PUNT/columns', 'POST', { name: '' }),
      projectParams,
    )

    expect(res.status).toBe(400)
    expect(mEmit).not.toHaveBeenCalled()
  })

  it('PATCH /columns/[columnId] emits column.updated', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue(column as never)
    vi.mocked(db.column.update).mockResolvedValue({ ...column, name: 'Testing' } as never)

    const res = await PATCH(
      request('/api/projects/PUNT/columns/col-9', 'PATCH', { name: 'Testing' }),
      columnParams,
    )

    expect(res.status).toBe(200)
    expect(mEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'column.updated',
        projectId: 'p1',
        columnId: 'col-9',
        userId: 'u1',
        tabId: 'tab-a',
      }),
    )
  })

  it('PATCH does not emit for an unknown column', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue(null as never)

    const res = await PATCH(
      request('/api/projects/PUNT/columns/col-9', 'PATCH', { name: 'Testing' }),
      columnParams,
    )

    expect(res.status).toBe(404)
    expect(mEmit).not.toHaveBeenCalled()
  })

  it('DELETE /columns/[columnId] emits column.deleted after moving its tickets', async () => {
    vi.mocked(db.column.findFirst)
      .mockResolvedValueOnce({ ...column, _count: { tickets: 2 } } as never)
      .mockResolvedValueOnce({ id: 'col-1' } as never)
    vi.mocked(db.column.count).mockResolvedValue(5 as never)
    vi.mocked(db.ticket.findMany).mockResolvedValue([
      { id: 't-second', columnId: 'col-9', order: 8, updatedAt: new Date(0), number: 2 },
      { id: 't-first', columnId: 'col-9', order: 3, updatedAt: new Date(0), number: 1 },
    ] as never)

    const res = await DELETE(
      request('/api/projects/PUNT/columns/col-9?moveTicketsTo=col-1', 'DELETE'),
      columnParams,
    )

    expect(res.status).toBe(200)
    // The tickets go to the bottom of the other column in the order they had,
    // through the position rule: never a bare column change that could tie
    expect(db.ticket.updateMany).not.toHaveBeenCalled()
    expect(placeTickets).toHaveBeenCalledWith(db, 'p1', [
      { ticketIds: ['t-first', 't-second'], columnId: 'col-1' },
    ])
    // For the undo: also the tickets the board did not know about
    expect(await res.json()).toEqual({ success: true, movedTicketIds: ['t-first', 't-second'] })
    expect(mEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'column.deleted',
        projectId: 'p1',
        columnId: 'col-9',
        userId: 'u1',
        tabId: 'tab-a',
      }),
    )
  })

  it('DELETE of a column with tickets and no target says how many there are', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue({ ...column, _count: { tickets: 2 } } as never)

    const res = await DELETE(request('/api/projects/PUNT/columns/col-9', 'DELETE'), columnParams)

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ticketCount: 2 })
    expect(mEmit).not.toHaveBeenCalled()
  })

  it('DELETE does not emit when the last column cannot be deleted', async () => {
    vi.mocked(db.column.findFirst).mockResolvedValue({ ...column, _count: { tickets: 0 } } as never)
    vi.mocked(db.column.count).mockResolvedValue(1 as never)

    const res = await DELETE(request('/api/projects/PUNT/columns/col-9', 'DELETE'), columnParams)

    expect(res.status).toBe(400)
    expect(mEmit).not.toHaveBeenCalled()
  })

  it('POST /columns/reorder emits one column.reordered event', async () => {
    vi.mocked(db.column.findMany).mockResolvedValue([{ id: 'col-9' }, { id: 'col-1' }] as never)
    vi.mocked(db.column.update).mockResolvedValue(column as never)

    const res = await REORDER(
      request('/api/projects/PUNT/columns/reorder', 'POST', { columnIds: ['col-9', 'col-1'] }),
      projectParams,
    )

    expect(res.status).toBe(200)
    expect(mEmit).toHaveBeenCalledTimes(1)
    expect(mEmit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'column.reordered',
        projectId: 'p1',
        userId: 'u1',
        tabId: 'tab-a',
      }),
    )
  })

  it('reorder does not emit when the column ids are invalid', async () => {
    vi.mocked(db.column.findMany).mockResolvedValue([{ id: 'col-9' }] as never)

    const res = await REORDER(
      request('/api/projects/PUNT/columns/reorder', 'POST', { columnIds: ['col-9', 'nope'] }),
      projectParams,
    )

    expect(res.status).toBe(400)
    expect(mEmit).not.toHaveBeenCalled()
  })
})
