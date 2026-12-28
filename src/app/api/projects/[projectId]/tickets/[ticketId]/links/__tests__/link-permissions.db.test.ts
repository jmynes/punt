/**
 * Who may link tickets (real test database, real permission checks, only the
 * session is mocked).
 *
 * A link is made, changed and removed on a ticket: the one the request names
 * in its path. That is an edit of that ticket, so it needs what editing it
 * needs: `tickets.manage_any`, or `tickets.manage_own` for a ticket the user
 * created. Membership of the project is not enough.
 *
 * The ticket at the other end only has to be in the same project: a member
 * may say that her own ticket is blocked by, or relates to, a ticket she
 * cannot edit. Whoever can edit either end can change or remove the link,
 * through that end.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FixtureUser, jsonRequest, memberProject } from '@/__tests__/utils/member-project'
import { db } from '@/lib/db'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

const session = vi.hoisted(() => ({ user: null as FixtureUser | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import { DELETE, PATCH } from '../[linkId]/route'
import { GET, POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('link-perm', 'LNKPM')
const { alice, bob, mallory, key: KEY } = fixture

/** A member whose role has no ticket permission at all. */
const VIEWER: FixtureUser = {
  id: 'link-perm-viewer',
  username: 'link-perm-viewer',
  name: 'Viewer',
  isSystemAdmin: false,
}

let alices1: string
let alices2: string
let mallorys: string

async function create(sourceId: string, targetTicketId: string, linkType = 'blocks') {
  const response = await POST(jsonRequest({ linkType, targetTicketId }), {
    params: Promise.resolve({ projectId: KEY, ticketId: sourceId }),
  })
  return { status: response.status, body: await response.json() }
}

async function change(ticketId: string, linkId: string, linkType: string) {
  const response = await PATCH(jsonRequest({ linkType }, 'PATCH'), {
    params: Promise.resolve({ projectId: KEY, ticketId, linkId }),
  })
  return { status: response.status, body: await response.json() }
}

async function remove(ticketId: string, linkId: string) {
  const response = await DELETE(jsonRequest(undefined, 'DELETE'), {
    params: Promise.resolve({ projectId: KEY, ticketId, linkId }),
  })
  return { status: response.status, body: await response.json() }
}

/** A link straight in the database. */
async function link(id: string, fromTicketId: string, toTicketId: string) {
  await db.ticketLink.create({
    data: { id: `link-perm-${id}`, fromTicketId, toTicketId, linkType: 'relates_to' },
  })
  return `link-perm-${id}`
}

const linkCount = () =>
  db.ticketLink.count({ where: { fromTicket: { projectId: fixture.projectId } } })
const typeOf = async (linkId: string) =>
  (await db.ticketLink.findUnique({ where: { id: linkId } }))?.linkType ?? null

beforeEach(async () => {
  await db.user.deleteMany({ where: { id: VIEWER.id } })
  await fixture.seed()
  await db.user.create({
    data: { id: VIEWER.id, username: VIEWER.username, name: VIEWER.name, passwordHash: 'x' },
  })
  const viewerRole = await db.role.create({
    data: { name: 'Viewer', projectId: fixture.projectId, position: 3, permissions: [] },
  })
  await db.projectMember.create({
    data: { userId: VIEWER.id, projectId: fixture.projectId, roleId: viewerRole.id },
  })
  alices1 = await fixture.ticket('alices-1', 1, alice)
  alices2 = await fixture.ticket('alices-2', 2, alice)
  mallorys = await fixture.ticket('mallorys', 3, mallory)
  session.user = mallory
})

afterAll(async () => {
  await fixture.cleanup()
  await db.user.deleteMany({ where: { id: VIEWER.id } })
})

describe('creating a link needs the right to edit the ticket it is made on', () => {
  it("refuses a member who may only manage her own tickets, on somebody else's ticket", async () => {
    const { status, body } = await create(alices1, alices2)
    const toHerOwn = await create(alices1, mallorys, 'is_blocked_by')

    expect(status).toBe(403)
    expect(body.error).toMatch(/^Forbidden/)
    expect(toHerOwn.status).toBe(403)
    expect(await linkCount()).toBe(0)
    expect(await db.ticketActivity.count({ where: { ticketId: alices1 } })).toBe(0)
  })

  it('refuses a member without any ticket permission, and tells no more than that', async () => {
    session.user = VIEWER

    const { status } = await create(alices1, alices2)
    const unknownTarget = await create(alices1, 'no-such-ticket')

    expect(status).toBe(403)
    expect(unknownTarget.status).toBe(403)
    expect(await linkCount()).toBe(0)
  })

  it('lets her link her own ticket to a ticket she cannot edit', async () => {
    const { status, body } = await create(mallorys, alices1, 'is_blocked_by')

    expect(status).toBe(201)
    expect(body.linkedTicket.id).toBe(alices1)
    expect(await linkCount()).toBe(1)
  })

  it('lets a member with tickets.manage_any, and the owner, link any tickets', async () => {
    session.user = bob
    expect((await create(alices1, alices2)).status).toBe(201)
    session.user = alice
    expect((await create(mallorys, alices2)).status).toBe(201)
  })

  it('still lets every member read the links of a ticket', async () => {
    await link('a', alices1, alices2)
    session.user = VIEWER

    const response = await GET(new Request('http://localhost/api'), {
      params: Promise.resolve({ projectId: KEY, ticketId: alices1 }),
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toHaveLength(1)
  })
})

describe('changing and removing a link needs the right to edit the ticket it is reached through', () => {
  it("refuses to change or remove a link between two of somebody else's tickets", async () => {
    const linkId = await link('a', alices1, alices2)

    const changed = await change(alices1, linkId, 'blocks')
    const changedFromTheOtherEnd = await change(alices2, linkId, 'blocks')
    const removed = await remove(alices1, linkId)
    const removedFromTheOtherEnd = await remove(alices2, linkId)

    expect(
      [changed, changedFromTheOtherEnd, removed, removedFromTheOtherEnd].map((r) => r.status),
    ).toEqual([403, 403, 403, 403])
    expect(await typeOf(linkId)).toBe('relates_to')
    expect(await db.ticketActivity.count({ where: { ticketId: alices1 } })).toBe(0)
  })

  it('lets her change and remove a link of her own ticket, but only through her own ticket', async () => {
    const linkId = await link('a', alices1, mallorys)

    expect((await change(alices1, linkId, 'blocks')).status).toBe(403)
    expect((await remove(alices1, linkId)).status).toBe(403)
    expect(await typeOf(linkId)).toBe('relates_to')

    expect((await change(mallorys, linkId, 'duplicates')).status).toBe(200)
    expect(await typeOf(linkId)).not.toBe('relates_to')
    expect((await remove(mallorys, linkId)).status).toBe(200)
    expect(await typeOf(linkId)).toBeNull()
  })

  it('lets a member with tickets.manage_any change and remove any link', async () => {
    const linkId = await link('a', alices1, alices2)
    session.user = bob

    expect((await change(alices1, linkId, 'blocks')).status).toBe(200)
    expect((await remove(alices2, linkId)).status).toBe(200)
    expect(await typeOf(linkId)).toBeNull()
  })
})
