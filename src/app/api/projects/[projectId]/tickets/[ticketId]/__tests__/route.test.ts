import { beforeEach, describe, expect, it, vi } from 'vitest'
import { logTicketActivity } from '@/lib/audit'
import { requireMembership, requireTicketPermission } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { retireTicketNumber } from '@/lib/ticket-number'
import { captureTicketSnapshot } from '@/lib/ticket-snapshot'
import { issueUndoToken } from '@/lib/undo-token'
import { DELETE, GET } from '../route'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'u1' }),
  requireProjectByKey: vi.fn(async (k: string) => k),
  requireMembership: vi.fn().mockResolvedValue(undefined),
  requirePermission: vi.fn().mockResolvedValue(undefined),
  requireTicketPermission: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/db', () => ({
  db: {
    ticket: { findFirst: vi.fn(), update: vi.fn(), delete: vi.fn() },
    ticketLink: { findMany: vi.fn() },
    $transaction: vi.fn(),
  },
}))
vi.mock('@/lib/events', () => ({ projectEvents: { emitTicketEvent: vi.fn() } }))
vi.mock('@/lib/audit', () => ({
  logTicketActivity: vi.fn(),
  logBatchChanges: vi.fn().mockResolvedValue({ activityIds: [] }),
  createActivityGroupId: vi.fn(() => 'g1'),
  computeTicketChanges: vi.fn(() => []),
}))
vi.mock('@/lib/ticket-number', () => ({
  retireTicketNumber: vi.fn(),
  TICKET_ALLOCATION_TRANSACTION_OPTIONS: { maxWait: 1, timeout: 1 },
}))
vi.mock('@/lib/ticket-snapshot', () => ({
  captureTicketSnapshot: vi.fn(),
  TICKET_SNAPSHOT_VERSION: 7,
}))
vi.mock('@/lib/undo-token', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/undo-token')>()),
  issueUndoToken: vi.fn(() => 'signed-token'),
}))
vi.mock('@/lib/prisma-selects', () => ({
  TICKET_SELECT_FULL: {},
  transformTicket: (t: unknown) => t,
}))

const mMembership = vi.mocked(requireMembership)
const mTicketPerm = vi.mocked(requireTicketPermission)
const mFindFirst = vi.mocked(db.ticket.findFirst)
const mLinkFindMany = vi.mocked(db.ticketLink.findMany)
const mDelete = vi.mocked(db.ticket.delete)
const mRetire = vi.mocked(retireTicketNumber)
const mCapture = vi.mocked(captureTicketSnapshot)
const mIssue = vi.mocked(issueUndoToken)
const mTransaction = vi.mocked(db.$transaction)
const SNAPSHOT = { ticket: { id: 't1', number: 5 } }
const params = Promise.resolve({ projectId: 'PUNT', ticketId: 't1' })

beforeEach(() => {
  vi.clearAllMocks()
  mMembership.mockResolvedValue(undefined as never)
  mTicketPerm.mockResolvedValue(undefined as never)
  mLinkFindMany.mockResolvedValue([] as never)
  mDelete.mockResolvedValue({ id: 't1' } as never)
  // The transaction runs its callback on the same mocked client
  mTransaction.mockImplementation((async (run: (tx: typeof db) => unknown) => run(db)) as never)
  mCapture.mockResolvedValue(SNAPSHOT as never)
  mIssue.mockReturnValue('signed-token')
})

describe('GET /api/projects/[projectId]/tickets/[ticketId]', () => {
  it('returns the ticket when found', async () => {
    mFindFirst.mockResolvedValue({ id: 't1', title: 'A' } as never)
    const res = await GET(new Request('http://localhost/x'), { params })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: 't1' })
  })

  it('returns 404 when the ticket is missing', async () => {
    mFindFirst.mockResolvedValue(null as never)
    const res = await GET(new Request('http://localhost/x'), { params })
    expect(res.status).toBe(404)
  })

  it('returns 403 when membership is forbidden', async () => {
    mMembership.mockRejectedValue(new Error('Forbidden: nope'))
    const res = await GET(new Request('http://localhost/x'), { params })
    expect(res.status).toBe(403)
  })
})

function delReq() {
  return new Request('http://localhost/x', { method: 'DELETE' })
}

describe('DELETE /api/projects/[projectId]/tickets/[ticketId]', () => {
  it('returns 404 when the ticket is missing', async () => {
    mFindFirst.mockResolvedValue(null as never)
    const res = await DELETE(delReq(), { params })
    expect(res.status).toBe(404)
  })

  it('deletes the ticket when found and permitted', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'u1',
      project: { key: 'PUNT' },
    } as never)
    const res = await DELETE(delReq(), { params })
    expect(res.status).toBe(200)
    expect(mDelete).toHaveBeenCalledWith({ where: { id: 't1' } })
  })

  it('answers with an undo token for what it deleted, signed for the deleting user', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'u1',
      project: { key: 'PUNT' },
    } as never)

    const res = await DELETE(delReq(), { params })

    expect(await res.json()).toEqual({ success: true, undoToken: 'signed-token' })
    // The snapshot is taken in the transaction that deletes, before the delete
    expect(mCapture).toHaveBeenCalledWith(db, 'PUNT', 't1')
    expect(mCapture.mock.invocationCallOrder[0]).toBeLessThan(mDelete.mock.invocationCallOrder[0])
    // ... and signed with the version of the snapshot, which restore checks
    expect(mIssue).toHaveBeenCalledWith(
      { kind: 'ticket', projectId: 'PUNT', userId: 'u1', version: 7 },
      SNAPSHOT,
    )
  })

  it('remembers in the token what it wrote on the tickets this one was blocking', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'u1',
      project: { key: 'PUNT' },
    } as never)
    const snapshot = { ticket: { id: 't1', number: 5 }, blockedTicketActivityIds: [] as string[] }
    mCapture.mockResolvedValue(snapshot as never)
    // t1 blocks b1, which has no other blocker
    mLinkFindMany.mockResolvedValueOnce([{ toTicketId: 'b1' }] as never)
    vi.mocked(logTicketActivity)
      .mockResolvedValueOnce('activity-blocker-deleted')
      .mockResolvedValueOnce('activity-unblocked')

    await DELETE(delReq(), { params })

    expect(vi.mocked(logTicketActivity).mock.calls.map(([id, , action]) => [id, action])).toEqual([
      ['b1', 'blocker_deleted'],
      ['b1', 'unblocked'],
    ])
    // Undo takes these entries back (see restoreTicketSnapshots)
    expect(mIssue).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        blockedTicketActivityIds: ['activity-blocker-deleted', 'activity-unblocked'],
      }),
    )
  })

  it('returns 404 and deletes nothing when the ticket was deleted in the meantime', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'u1',
      project: { key: 'PUNT' },
    } as never)
    mCapture.mockResolvedValue(null)

    const res = await DELETE(delReq(), { params })

    expect(res.status).toBe(404)
    expect(mDelete).not.toHaveBeenCalled()
    expect(mIssue).not.toHaveBeenCalled()
  })

  it('retires the number of the ticket before deleting it, so it is never reused', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'u1',
      project: { key: 'PUNT' },
    } as never)
    await DELETE(delReq(), { params })
    expect(mRetire).toHaveBeenCalledWith(db, 'PUNT', 5)
    expect(mRetire.mock.invocationCallOrder[0]).toBeLessThan(mDelete.mock.invocationCallOrder[0])
  })

  it('retires no number when the ticket may not be deleted', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'other',
      project: { key: 'PUNT' },
    } as never)
    mTicketPerm.mockRejectedValue(new Error('Forbidden: cannot delete'))
    await DELETE(delReq(), { params })
    expect(mRetire).not.toHaveBeenCalled()
  })

  it('returns 403 when the delete permission is denied', async () => {
    mFindFirst.mockResolvedValue({
      id: 't1',
      number: 5,
      creatorId: 'someone-else',
      project: { key: 'PUNT' },
    } as never)
    mTicketPerm.mockRejectedValue(new Error('Forbidden: cannot delete'))
    const res = await DELETE(delReq(), { params })
    expect(res.status).toBe(403)
    expect(mDelete).not.toHaveBeenCalled()
  })
})
