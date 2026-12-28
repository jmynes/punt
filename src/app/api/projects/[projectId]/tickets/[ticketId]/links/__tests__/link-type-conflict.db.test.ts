/**
 * Changing a link to a type the same pair of tickets already has.
 *
 * "A blocks B" and "B is blocked by A" are one link stored as different rows,
 * and the unique key covers (from, to, type). The PATCH route updated the row
 * without looking: a change to an existing (from, to, type) failed on the
 * unique key with a 500, and a change to the inverse of an existing link was
 * stored as a duplicate. Both must answer as the create route does.
 *
 * Real test database and real handlers; the session is mocked.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ACTOR_ID = 'link-type-actor'
const PROJECT_ID = 'link-type-project'
const PROJECT_KEY = 'LNKTYPE'
const A = 'link-type-ticket-a'
const B = 'link-type-ticket-b'

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: 'link-type-actor' } })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))

import { PATCH } from '../[linkId]/route'
import { POST } from '../route'

type Result = { status: number; body: Record<string, unknown> }

function jsonRequest(method: string, body: unknown) {
  return new Request('http://localhost/api/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json() }
}

/** PATCH the link as seen from `ticketId` */
function changeType(ticketId: string, linkId: string, linkType: string) {
  return PATCH(jsonRequest('PATCH', { linkType }), {
    params: Promise.resolve({ projectId: PROJECT_KEY, ticketId, linkId }),
  }).then(read)
}

async function cleanup() {
  await db.project.deleteMany({ where: { OR: [{ id: PROJECT_ID }, { key: PROJECT_KEY }] } })
  await db.user.deleteMany({ where: { id: ACTOR_ID } })
}

const linkRows = () =>
  db.ticketLink.findMany({
    where: { OR: [{ fromTicketId: A }, { fromTicketId: B }] },
    select: { fromTicketId: true, toTicketId: true, linkType: true },
    orderBy: [{ fromTicketId: 'asc' }, { linkType: 'asc' }],
  })

const ALREADY_EXISTS = { status: 400, body: { error: 'This link already exists' } }

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('PATCH .../links/[linkId] to a type the pair already has', () => {
  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await cleanup()
    await db.user.create({
      data: { id: ACTOR_ID, username: ACTOR_ID, name: 'Actor', isSystemAdmin: true },
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Link types',
        key: PROJECT_KEY,
        columns: { create: [{ id: 'link-type-column', name: 'To Do', order: 0 }] },
        tickets: {
          create: [
            { id: A, number: 1, title: 'A', order: 0, columnId: 'link-type-column' },
            { id: B, number: 2, title: 'B', order: 1, columnId: 'link-type-column' },
          ],
        },
      },
    })
  })

  afterAll(cleanup)

  it('answers "This link already exists" for the same direction', async () => {
    await db.ticketLink.create({ data: { fromTicketId: A, toTicketId: B, linkType: 'blocks' } })
    const relates = await db.ticketLink.create({
      data: { fromTicketId: A, toTicketId: B, linkType: 'relates_to' },
    })

    expect(await changeType(A, relates.id, 'blocks')).toEqual(ALREADY_EXISTS)
    expect(await linkRows()).toEqual([
      { fromTicketId: A, toTicketId: B, linkType: 'blocks' },
      { fromTicketId: A, toTicketId: B, linkType: 'relates_to' },
    ])
  })

  it('answers the same when the request comes from the other ticket of the link', async () => {
    await db.ticketLink.create({ data: { fromTicketId: A, toTicketId: B, linkType: 'blocks' } })
    const relates = await db.ticketLink.create({
      data: { fromTicketId: A, toTicketId: B, linkType: 'relates_to' },
    })

    // Seen from B, "A blocks B" is "is blocked by"
    expect(await changeType(B, relates.id, 'is_blocked_by')).toEqual(ALREADY_EXISTS)
  })

  it('answers the same for the inverse direction (A blocks B, B is blocked by A)', async () => {
    await db.ticketLink.create({ data: { fromTicketId: A, toTicketId: B, linkType: 'blocks' } })
    // The same pair, stored from B
    const relates = await db.ticketLink.create({
      data: { fromTicketId: B, toTicketId: A, linkType: 'relates_to' },
    })

    expect(await changeType(B, relates.id, 'is_blocked_by')).toEqual(ALREADY_EXISTS)
    expect(await linkRows()).toEqual([
      { fromTicketId: A, toTicketId: B, linkType: 'blocks' },
      { fromTicketId: B, toTicketId: A, linkType: 'relates_to' },
    ])
  })

  it('still changes the type when the pair has no such link', async () => {
    const link = await db.ticketLink.create({
      data: { fromTicketId: A, toTicketId: B, linkType: 'relates_to' },
    })

    expect(await changeType(A, link.id, 'blocks')).toEqual({ status: 200, body: { success: true } })
    // Setting the type it already has is not a conflict with itself
    expect(await changeType(A, link.id, 'blocks')).toEqual({ status: 200, body: { success: true } })
    expect(await linkRows()).toEqual([{ fromTicketId: A, toTicketId: B, linkType: 'blocks' }])
  })

  it('lets only one of a concurrent change and create of the same link through', async () => {
    const link = await db.ticketLink.create({
      data: { fromTicketId: A, toTicketId: B, linkType: 'relates_to' },
    })

    // The create asks from B for the inverse of what the change stores from A:
    // only the lock on the pair makes one request see the other's row
    const results = await Promise.all([
      changeType(A, link.id, 'blocks'),
      POST(jsonRequest('POST', { linkType: 'is_blocked_by', targetTicketId: A }), {
        params: Promise.resolve({ projectId: PROJECT_KEY, ticketId: B }),
      }).then(read),
    ])

    const refused = results.filter((result) => result.status === 400)
    expect(refused).toHaveLength(1)
    expect(refused[0].body).toEqual({ error: 'This link already exists' })
    expect(
      (await linkRows()).filter(
        (row) => row.linkType === 'blocks' || row.linkType === 'is_blocked_by',
      ),
    ).toHaveLength(1)
  })
})
