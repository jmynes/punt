/**
 * Pasting a copy of a ticket whose people have left the project (real test
 * database, real permission checks, only the session is mocked).
 *
 * A copy names the assignee and the watchers of the original. If one of them
 * was removed from the project after the ticket was copied, the batch create
 * refused the whole paste with "Assignee must be a project member", and the
 * user could do nothing about it: the copy is made by the client from what is
 * on the board. With `dropFormerMembers` the copy is made without that person
 * and the answer says so. A request that does not ask for it is still refused.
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

import { POST as BATCH } from '../batch/route'
import { POST as CREATE } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const fixture = memberProject('paste-left', 'PSTLF')
const { alice, bob, mallory, key: KEY, todoColumnId } = fixture

/** Someone who was never in the project, and someone who does not exist. */
const STRANGER = 'paste-left-stranger'
const NOBODY = 'paste-left-nobody'

async function paste(tickets: Array<Record<string, unknown>>, flags: Record<string, unknown> = {}) {
  const response = await BATCH(
    jsonRequest({
      ...flags,
      tickets: tickets.map((ticket) => ({ columnId: todoColumnId, ...ticket })),
    }),
    { params: Promise.resolve({ projectId: KEY }) },
  )
  return { status: response.status, body: await response.json() }
}

const DROP = { dropFormerMembers: true }

const created = () =>
  db.ticket.findMany({
    where: { projectId: fixture.projectId },
    orderBy: { number: 'asc' },
    select: {
      id: true,
      number: true,
      title: true,
      assigneeId: true,
      watchers: { select: { userId: true }, orderBy: { userId: 'asc' } },
    },
  })

/** Bob is taken out of the project, as a project admin would. */
const bobLeaves = () => db.projectMember.deleteMany({ where: { userId: bob.id } })

beforeEach(async () => {
  await db.user.deleteMany({ where: { id: STRANGER } })
  await fixture.seed()
  await db.user.create({
    data: { id: STRANGER, username: STRANGER, name: 'Stranger', passwordHash: 'x' },
  })
  session.user = mallory
})

afterAll(async () => {
  await fixture.cleanup()
  await db.user.deleteMany({ where: { id: STRANGER } })
})

describe('pasting a ticket whose assignee or watcher left the project', () => {
  it('creates the copy without the assignee who left, and says so', async () => {
    await bobLeaves()

    const pasted = await paste([{ title: 'Copy', assigneeId: bob.id }], DROP)

    expect(pasted.status).toBe(201)
    expect(pasted.body.tickets).toHaveLength(1)
    expect(pasted.body.tickets[0].assigneeId).toBeNull()
    expect(pasted.body.notes).toEqual([
      {
        ticketId: pasted.body.tickets[0].id,
        key: `PSTLF-${pasted.body.tickets[0].number}`,
        notes: ['without its assignee (no longer a member of the project)'],
      },
    ])
    expect(await created()).toEqual([
      expect.objectContaining({ title: 'Copy', assigneeId: null, watchers: [] }),
    ])
  })

  it('creates the copy without the watchers who left, and keeps the ones who are still there', async () => {
    await bobLeaves()

    const pasted = await paste(
      [
        { title: 'One left', assigneeId: alice.id, watcherIds: [alice.id, bob.id] },
        { title: 'Two left', watcherIds: [bob.id, STRANGER, mallory.id] },
      ],
      DROP,
    )

    expect(pasted.status).toBe(201)
    expect(pasted.body.notes.map((note: { notes: string[] }) => note.notes)).toEqual([
      ['without 1 watcher (no longer a member of the project)'],
      ['without 2 watchers (no longer members of the project)'],
    ])
    expect(await created()).toEqual([
      expect.objectContaining({
        title: 'One left',
        assigneeId: alice.id,
        watchers: [{ userId: alice.id }],
      }),
      expect.objectContaining({ title: 'Two left', watchers: [{ userId: mallory.id }] }),
    ])
  })

  it('names only the tickets that lost someone, each with everything it lost', async () => {
    await bobLeaves()

    const pasted = await paste(
      [
        { title: 'Untouched', assigneeId: alice.id, watcherIds: [mallory.id] },
        { title: 'Lost both', assigneeId: bob.id, watcherIds: [bob.id] },
        { title: 'Nobody on it' },
      ],
      DROP,
    )

    expect(pasted.status).toBe(201)
    const [, lostBoth] = pasted.body.tickets
    expect(pasted.body.notes).toEqual([
      {
        ticketId: lostBoth.id,
        key: `PSTLF-${lostBoth.number}`,
        notes: [
          'without its assignee (no longer a member of the project)',
          'without 1 watcher (no longer a member of the project)',
        ],
      },
    ])
    expect((await created()).map((t) => [t.title, t.assigneeId, t.watchers.length])).toEqual([
      ['Untouched', alice.id, 1],
      ['Lost both', null, 0],
      ['Nobody on it', null, 0],
    ])
  })

  it('says nothing when everyone is still a member', async () => {
    const pasted = await paste(
      [{ title: 'Copy', assigneeId: bob.id, watcherIds: [alice.id, bob.id] }],
      DROP,
    )

    expect(pasted.status).toBe(201)
    expect(pasted.body.notes).toEqual([])
    expect(await created()).toEqual([
      expect.objectContaining({
        assigneeId: bob.id,
        watchers: [{ userId: alice.id }, { userId: bob.id }],
      }),
    ])
  })

  it('never puts someone from outside the project on a ticket: not a stranger, not an id that is nobody', async () => {
    const pasted = await paste(
      [
        { title: 'Stranger', assigneeId: STRANGER, watcherIds: [STRANGER] },
        { title: 'Nobody', assigneeId: NOBODY, watcherIds: [NOBODY] },
      ],
      DROP,
    )

    expect(pasted.status).toBe(201)
    expect((await created()).map((t) => [t.assigneeId, t.watchers])).toEqual([
      [null, []],
      [null, []],
    ])
    expect(await db.ticketWatcher.count({ where: { userId: { in: [STRANGER, NOBODY] } } })).toBe(0)
  })
})

describe('everything else is still refused', () => {
  it('refuses the same tickets when the request does not ask for it', async () => {
    await bobLeaves()

    const assignee = await paste([{ title: 'Fine' }, { title: 'Copy', assigneeId: bob.id }])
    const watcher = await paste([{ title: 'Copy', watcherIds: [bob.id] }], {
      dropFormerMembers: false,
    })

    expect(assignee.status).toBe(400)
    expect(assignee.body).toEqual({ error: 'Assignee must be a project member', index: 1 })
    expect(watcher.status).toBe(400)
    expect(watcher.body).toEqual({ error: 'All watchers must be project members', index: 0 })
    expect(await created()).toEqual([])
  })

  it('still checks the rest of a ticket: a reporter from outside, a column of another project', async () => {
    await bobLeaves()

    const reporter = await paste([{ title: 'Copy', assigneeId: bob.id, reporterId: bob.id }], DROP)
    const column = await paste([{ title: 'Copy', assigneeId: bob.id, columnId: 'nowhere' }], DROP)

    expect(reporter.status).toBe(400)
    expect(reporter.body.error).toBe('Reporter must be a project member')
    expect(column.status).toBe(400)
    expect(await created()).toEqual([])
  })

  it('does not relax the single create: a ticket cannot be assigned to someone outside', async () => {
    await bobLeaves()

    const response = await CREATE(
      jsonRequest({
        title: 'New',
        columnId: todoColumnId,
        assigneeId: bob.id,
        dropFormerMembers: true,
      }),
      { params: Promise.resolve({ projectId: KEY }) },
    )

    expect(response.status).toBe(400)
    expect(await created()).toEqual([])
  })

  it('still needs the permission to create tickets', async () => {
    await db.role.update({
      where: { id: 'paste-left-role-member' },
      data: { permissions: [] },
    })

    const pasted = await paste([{ title: 'Copy' }], DROP)

    expect(pasted.status).toBe(403)
    expect(await created()).toEqual([])
  })
})
