/**
 * Tickets, comments, activity and links name people (assignee, reporter,
 * watchers, authors). None of those payloads carries an email address: they
 * go to every member of the project, and to a system admin they are no
 * different (real handlers and test database; only the session is mocked).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { USER_SELECT_SUMMARY } from '@/lib/prisma-selects'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { GET as getActivity } from '../[ticketId]/activity/route'
import { GET as getComments } from '../[ticketId]/comments/route'
import { GET as getLinks } from '../[ticketId]/links/route'
import { GET as getTicket } from '../[ticketId]/route'
import { GET as listTickets } from '../route'
import { GET as searchTickets } from '../search/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'noemail-project', key: 'NOEMAIL' }
const VIEWER = 'noemail-viewer'
const ASSIGNEE = 'noemail-assignee'
const REPORTER = 'noemail-reporter'
const WATCHER = 'noemail-watcher'
const ADMIN = 'noemail-admin'
const USERS = [VIEWER, ASSIGNEE, REPORTER, WATCHER, ADMIN]
const TICKET = 'noemail-ticket'
const LINKED = 'noemail-linked'

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
}

beforeAll(async () => {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({
      id,
      username: id,
      name: `Person ${id}`,
      email: `${id}@noemail.example`,
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'No email', key: PROJECT.key } })
  const role = await db.role.create({
    data: { name: 'Member', projectId: PROJECT.id, position: 1, permissions: [] },
  })
  await db.projectMember.createMany({
    data: [VIEWER, ASSIGNEE, REPORTER, WATCHER].map((userId) => ({
      userId,
      projectId: PROJECT.id,
      roleId: role.id,
    })),
  })
  const column = await db.column.create({
    data: { name: 'To Do', order: 0, projectId: PROJECT.id },
  })
  for (const [id, number] of [
    [TICKET, 1],
    [LINKED, 2],
  ] as const) {
    await db.ticket.create({
      data: {
        id,
        number,
        title: `Findable ticket ${number}`,
        order: number,
        projectId: PROJECT.id,
        columnId: column.id,
        creatorId: REPORTER,
        assigneeId: ASSIGNEE,
        watchers: { create: { userId: WATCHER } },
      },
    })
  }
  await db.comment.create({ data: { ticketId: TICKET, authorId: REPORTER, content: 'A comment' } })
  await db.ticketActivity.createMany({
    data: [
      { ticketId: TICKET, userId: REPORTER, action: 'created' },
      // The new value of an assignment is shown as that person
      {
        ticketId: TICKET,
        userId: REPORTER,
        action: 'assigned',
        field: 'assignee',
        newValue: ASSIGNEE,
      },
    ],
  })
  await db.ticketLink.create({
    data: { fromTicketId: TICKET, toTicketId: LINKED, linkType: 'relates_to' },
  })
})

afterAll(cleanup)

const base = 'http://localhost/api/projects/NOEMAIL/tickets'
const projectParams = { params: Promise.resolve({ projectId: PROJECT.key }) }
const ticketParams = { params: Promise.resolve({ projectId: PROJECT.key, ticketId: TICKET }) }

/** Each payload, and one thing that proves it is not empty. */
const PAYLOADS: Array<[string, () => Promise<Response>, string]> = [
  ['the ticket list', () => listTickets(new Request(base), projectParams), ASSIGNEE],
  ['one ticket', () => getTicket(new Request(`${base}/${TICKET}`), ticketParams), WATCHER],
  [
    'the comments of a ticket',
    () => getComments(new Request(`${base}/${TICKET}/comments`), ticketParams),
    REPORTER,
  ],
  [
    'the activity of a ticket',
    () => getActivity(new Request(`${base}/${TICKET}/activity`), ticketParams),
    ASSIGNEE,
  ],
  [
    'the links of a ticket',
    () => getLinks(new Request(`${base}/${TICKET}/links`), ticketParams),
    ASSIGNEE,
  ],
  [
    'a ticket search',
    () => searchTickets(new Request(`${base}/search?q=Findable`), projectParams),
    'Findable',
  ],
]

describe('people named in ticket payloads', () => {
  it('come from a select without the email address', () => {
    expect(USER_SELECT_SUMMARY).not.toHaveProperty('email')
    expect(Object.keys(USER_SELECT_SUMMARY).sort()).toEqual(
      ['avatar', 'avatarColor', 'id', 'name', 'username'].sort(),
    )
  })

  describe.each([
    ['a project member', VIEWER],
    ['a system admin', ADMIN],
  ])('for %s', (_who, userId) => {
    it.each(PAYLOADS)('%s has names and no email address', async (_name, request, expected) => {
      caller.sessionUserId = userId

      const response = await request()
      const text = await response.text()

      expect(response.status).toBe(200)
      expect(text).toContain(expected)
      expect(text).not.toContain('@noemail.example')
      expect(text).not.toContain('"email"')
    })
  })
})
