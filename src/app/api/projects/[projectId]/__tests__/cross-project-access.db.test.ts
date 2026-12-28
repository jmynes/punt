/**
 * Integration tests for project isolation (real test database, real permission
 * checks, only the session is mocked).
 *
 * Two projects, A and B, each with its own owner. The tests check that
 * - the owner of A cannot reach B's tickets, comments, attachments, links,
 *   sprints, columns, labels, roles or members by putting their ids into
 *   A's URLs or request bodies, and
 * - a signed-in user who is in neither project gets nothing from B.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { ALL_PERMISSIONS } from '@/lib/permissions'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

type Actor = { id: string; username: string; name: string; isSystemAdmin: boolean }

const session = vi.hoisted(() => ({ user: null as Actor | null }))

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

import * as columnItem from '../columns/[columnId]/route'
import * as projectEventsRoute from '../events/route'
import * as labelItem from '../labels/[labelId]/route'
import * as labelList from '../labels/route'
import * as memberItem from '../members/[memberId]/route'
import * as memberList from '../members/route'
import * as roleItem from '../roles/[roleId]/route'
import * as roleList from '../roles/route'
import * as projectItem from '../route'
import * as sprintItem from '../sprints/[sprintId]/route'
import * as sprintStart from '../sprints/[sprintId]/start/route'
import * as sprintList from '../sprints/route'
import * as activityList from '../tickets/[ticketId]/activity/route'
import * as attachmentItem from '../tickets/[ticketId]/attachments/[attachmentId]/route'
import * as attachmentList from '../tickets/[ticketId]/attachments/route'
import * as commentItem from '../tickets/[ticketId]/comments/[commentId]/route'
import * as commentList from '../tickets/[ticketId]/comments/route'
import * as linkItem from '../tickets/[ticketId]/links/[linkId]/route'
import * as linkList from '../tickets/[ticketId]/links/route'
import * as ticketMove from '../tickets/[ticketId]/move/route'
import * as ticketItem from '../tickets/[ticketId]/route'
import * as ticketList from '../tickets/route'
import * as ticketSearch from '../tickets/search/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/** Appears in every piece of project B's content; must never reach an outsider. */
const SECRET = 'xproj-secret'

const ALICE: Actor = {
  id: 'xproj-alice',
  username: 'xproj-alice',
  name: 'Alice',
  isSystemAdmin: false,
}
const BOB: Actor = { id: 'xproj-bob', username: 'xproj-bob', name: 'Bob', isSystemAdmin: false }
const OUTSIDER: Actor = {
  id: 'xproj-outsider',
  username: 'xproj-outsider',
  name: 'Outsider',
  isSystemAdmin: false,
}
/** Was a member of B once (uploaded an attachment there), is not any more. */
const FORMER: Actor = {
  id: 'xproj-former',
  username: 'xproj-former',
  name: 'Former',
  isSystemAdmin: false,
}
const USERS = [ALICE, BOB, OUTSIDER, FORMER]

/** Ids of everything seeded in one project. */
function ids(prefix: 'a' | 'b') {
  const p = `xproj-${prefix}`
  return {
    project: p,
    key: prefix === 'a' ? 'XPRJA' : 'XPRJB',
    ownerRole: `${p}-role-owner`,
    memberRole: `${p}-role-member`,
    member: `${p}-member`,
    column: `${p}-col-todo`,
    doneColumn: `${p}-col-done`,
    sprint: `${p}-sprint`,
    label: `${p}-label`,
    ticket: `${p}-ticket-1`,
    ticket2: `${p}-ticket-2`,
    comment: `${p}-comment`,
    attachment: `${p}-attachment`,
    link: `${p}-link`,
  }
}
const A = ids('a')
const B = ids('b')
/** A second, empty project of Alice's: somewhere she may move tickets to. */
const C = { project: 'xproj-c', key: 'XPRJC', ownerRole: 'xproj-c-role-owner' }

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [A.project, B.project, C.project] } } })
  await db.user.deleteMany({ where: { id: { in: USERS.map((u) => u.id) } } })
}

async function seedProject(p: ReturnType<typeof ids>, owner: Actor, marker: string) {
  await db.project.create({
    data: { id: p.project, name: `${marker} project`, key: p.key, description: `${marker} plan` },
  })
  await db.role.createMany({
    data: [
      {
        id: p.ownerRole,
        name: 'Owner',
        projectId: p.project,
        isDefault: true,
        position: 0,
        permissions: [...ALL_PERMISSIONS],
      },
      { id: p.memberRole, name: 'Member', projectId: p.project, isDefault: true, position: 2 },
    ],
  })
  await db.projectMember.create({
    data: { id: p.member, userId: owner.id, projectId: p.project, roleId: p.ownerRole },
  })
  await db.column.createMany({
    data: [
      { id: p.column, name: `${marker} todo`, order: 0, projectId: p.project },
      { id: p.doneColumn, name: 'Done', order: 1, projectId: p.project },
    ],
  })
  await db.sprint.create({
    data: {
      id: p.sprint,
      name: `${marker} sprint`,
      number: 1,
      goal: `${marker} goal`,
      projectId: p.project,
    },
  })
  await db.label.create({
    data: { id: p.label, name: `${marker} label`, color: '#112233', projectId: p.project },
  })
  await db.ticket.createMany({
    data: [
      {
        id: p.ticket,
        number: 1,
        order: 0,
        title: `${marker} ticket one`,
        description: `${marker} description`,
        projectId: p.project,
        columnId: p.column,
        creatorId: owner.id,
      },
      {
        id: p.ticket2,
        number: 2,
        order: 1,
        title: `${marker} ticket two`,
        projectId: p.project,
        columnId: p.column,
        creatorId: owner.id,
      },
    ],
  })
  await db.comment.create({
    data: { id: p.comment, content: `${marker} comment`, ticketId: p.ticket, authorId: owner.id },
  })
  await db.attachment.create({
    data: {
      id: p.attachment,
      filename: `${marker}.txt`,
      mimeType: 'text/plain',
      size: 1,
      url: `/uploads/${marker}.txt`,
      ticketId: p.ticket,
      uploaderId: owner.id,
    },
  })
  await db.ticketLink.create({
    data: { id: p.link, fromTicketId: p.ticket, toTicketId: p.ticket2, linkType: 'relates_to' },
  })
}

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((u) => ({
      id: u.id,
      username: u.username,
      name: u.name,
      email: `${u.username}@example.test`,
      passwordHash: 'x',
    })),
  })
  await seedProject(A, ALICE, 'alpha')
  await seedProject(B, BOB, SECRET)
  await db.project.create({ data: { id: C.project, name: 'gamma project', key: C.key } })
  await db.role.create({
    data: {
      id: C.ownerRole,
      name: 'Owner',
      projectId: C.project,
      isDefault: true,
      position: 0,
      permissions: [...ALL_PERMISSIONS],
    },
  })
  await db.projectMember.create({
    data: { userId: ALICE.id, projectId: C.project, roleId: C.ownerRole },
  })
  await db.column.create({
    data: { id: 'xproj-c-col-todo', name: 'To Do', order: 0, projectId: C.project },
  })
  // The former member's upload is still attached to a ticket in B
  await db.attachment.update({ where: { id: B.attachment }, data: { uploaderId: FORMER.id } })
}

// biome-ignore lint/suspicious/noExplicitAny: route handlers differ in their params type
type Handler = (request: Request, context: { params: Promise<any> }) => Promise<Response>

/** Calls a route handler as `actor` and returns the status and the raw body text. */
async function call(
  actor: Actor,
  handler: Handler,
  method: string,
  params: Record<string, string>,
  body?: unknown,
  query = '',
) {
  session.user = actor
  const response = await handler(
    new Request(`http://localhost/api${query}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve(params) },
  )
  // An event stream never ends, so only read the body of ordinary responses
  const isStream = response.headers.get('Content-Type')?.includes('text/event-stream') ?? false
  const text = isStream ? '' : await response.text()
  return { status: response.status, text }
}

/** B's rows that the tests try to change, to prove they were left alone. */
async function snapshotOfB() {
  const [tickets, comments, attachments, links, sprints, columns, labels, roles, members] =
    await Promise.all([
      db.ticket.findMany({
        where: { projectId: B.project },
        select: { id: true, title: true, columnId: true, sprintId: true, projectId: true },
        orderBy: { id: 'asc' },
      }),
      db.comment.findMany({
        where: { ticket: { projectId: B.project } },
        select: { id: true, content: true },
      }),
      db.attachment.findMany({
        where: { ticket: { projectId: B.project } },
        select: { id: true },
      }),
      db.ticketLink.findMany({
        where: { fromTicket: { projectId: B.project } },
        select: { id: true, linkType: true },
      }),
      db.sprint.findMany({
        where: { projectId: B.project },
        select: { id: true, name: true, status: true },
      }),
      db.column.findMany({
        where: { projectId: B.project },
        select: { id: true, name: true },
        orderBy: { id: 'asc' },
      }),
      db.label.findMany({ where: { projectId: B.project }, select: { id: true, name: true } }),
      db.role.findMany({
        where: { projectId: B.project },
        select: { id: true, name: true },
        orderBy: { id: 'asc' },
      }),
      db.projectMember.findMany({
        where: { projectId: B.project },
        select: { id: true, userId: true, roleId: true },
      }),
    ])
  return { tickets, comments, attachments, links, sprints, columns, labels, roles, members }
}

describe('project isolation', () => {
  beforeAll(seed)
  afterAll(cleanup)

  let before: Awaited<ReturnType<typeof snapshotOfB>>
  beforeEach(async () => {
    before = await snapshotOfB()
  })

  /** Asserts the response gave nothing of B away and B's rows are unchanged. */
  async function expectRefused(result: { status: number; text: string }, status: number) {
    expect(result.text).not.toContain(SECRET)
    expect(result.status).toBe(status)
    expect(await snapshotOfB()).toEqual(before)
  }

  describe('the fixture works for its own members (control)', () => {
    it('lets the owner of B read B', async () => {
      const ticket = await call(BOB, ticketItem.GET, 'GET', {
        projectId: B.key,
        ticketId: B.ticket,
      })
      const comment = await call(BOB, commentItem.GET, 'GET', {
        projectId: B.key,
        ticketId: B.ticket,
        commentId: B.comment,
      })

      expect(ticket.status).toBe(200)
      expect(ticket.text).toContain(SECRET)
      expect(comment.status).toBe(200)
      expect(comment.text).toContain(SECRET)
    })

    it('lets the owner of A use her own sprint and label on her ticket', async () => {
      const result = await call(
        ALICE,
        ticketItem.PATCH,
        'PATCH',
        { projectId: A.key, ticketId: A.ticket2 },
        { sprintId: A.sprint, labelIds: [A.label] },
      )

      expect(result.status).toBe(200)
      const ticket = await db.ticket.findUnique({
        where: { id: A.ticket2 },
        select: { sprintId: true, labels: { select: { id: true } } },
      })
      expect(ticket).toEqual({ sprintId: A.sprint, labels: [{ id: A.label }] })
    })
  })

  describe("the owner of A, using A's URLs with B's ids", () => {
    const inA = { projectId: A.key }

    describe('tickets', () => {
      it('cannot read, edit or delete a ticket of B', async () => {
        const params = { ...inA, ticketId: B.ticket }

        await expectRefused(await call(ALICE, ticketItem.GET, 'GET', params), 404)
        await expectRefused(
          await call(ALICE, ticketItem.PATCH, 'PATCH', params, { title: 'taken' }),
          404,
        )
        await expectRefused(await call(ALICE, ticketItem.DELETE, 'DELETE', params), 404)
        await expectRefused(await call(ALICE, activityList.GET, 'GET', params), 404)
      })

      it('cannot batch-move a ticket of B', async () => {
        const result = await call(ALICE, ticketList.PATCH, 'PATCH', inA, {
          ticketIds: [B.ticket],
          toColumnId: A.column,
          newOrder: 0,
        })

        await expectRefused(result, 400)
      })

      it('cannot move a ticket of B out through A, nor move her own ticket into B', async () => {
        await expectRefused(
          await call(
            ALICE,
            ticketMove.POST,
            'POST',
            { ...inA, ticketId: B.ticket },
            { targetProjectId: C.key },
          ),
          404,
        )
        await expectRefused(
          await call(
            ALICE,
            ticketMove.POST,
            'POST',
            { ...inA, ticketId: A.ticket },
            { targetProjectId: B.key },
          ),
          403,
        )
      })

      it("cannot create a ticket that points at B's column or parent ticket", async () => {
        await expectRefused(
          await call(ALICE, ticketList.POST, 'POST', inA, { title: 't', columnId: B.column }),
          400,
        )
        await expectRefused(
          await call(ALICE, ticketList.POST, 'POST', inA, {
            title: 't',
            columnId: A.column,
            parentId: B.ticket,
          }),
          400,
        )
      })

      it("cannot create a ticket in B's sprint", async () => {
        const result = await call(ALICE, ticketList.POST, 'POST', inA, {
          title: 't',
          columnId: A.column,
          sprintId: B.sprint,
        })

        await expectRefused(result, 400)
        expect(await db.ticket.count({ where: { sprintId: B.sprint } })).toBe(0)
      })

      it("cannot create a ticket with B's label", async () => {
        const result = await call(ALICE, ticketList.POST, 'POST', inA, {
          title: 't',
          columnId: A.column,
          labelIds: [A.label, B.label],
        })

        await expectRefused(result, 400)
        expect(await db.ticket.count({ where: { labels: { some: { id: B.label } } } })).toBe(0)
      })

      it("cannot put her own ticket into B's sprint", async () => {
        const result = await call(
          ALICE,
          ticketItem.PATCH,
          'PATCH',
          { ...inA, ticketId: A.ticket },
          { sprintId: B.sprint },
        )

        await expectRefused(result, 400)
        expect(await db.ticket.count({ where: { sprintId: B.sprint } })).toBe(0)
      })

      it("cannot put B's label on her own ticket", async () => {
        const result = await call(
          ALICE,
          ticketItem.PATCH,
          'PATCH',
          { ...inA, ticketId: A.ticket },
          { labelIds: [B.label] },
        )

        await expectRefused(result, 400)
        expect(await db.ticket.count({ where: { labels: { some: { id: B.label } } } })).toBe(0)
      })
    })

    describe('comments', () => {
      const params = { ...inA, ticketId: B.ticket, commentId: B.comment }

      it('cannot list or add comments on a ticket of B', async () => {
        const onTicket = { ...inA, ticketId: B.ticket }

        await expectRefused(await call(ALICE, commentList.GET, 'GET', onTicket), 404)
        await expectRefused(
          await call(ALICE, commentList.POST, 'POST', onTicket, { content: 'hi' }),
          404,
        )
      })

      it('cannot read a comment of B', async () => {
        await expectRefused(await call(ALICE, commentItem.GET, 'GET', params), 404)
      })

      it('cannot edit a comment of B', async () => {
        const result = await call(ALICE, commentItem.PATCH, 'PATCH', params, {
          content: 'rewritten',
        })

        await expectRefused(result, 404)
      })

      it('cannot delete a comment of B', async () => {
        await expectRefused(await call(ALICE, commentItem.DELETE, 'DELETE', params), 404)
      })

      it("cannot reach B's comment through one of her own tickets either", async () => {
        const viaOwnTicket = { ...inA, ticketId: A.ticket, commentId: B.comment }

        await expectRefused(await call(ALICE, commentItem.GET, 'GET', viaOwnTicket), 404)
        await expectRefused(await call(ALICE, commentItem.DELETE, 'DELETE', viaOwnTicket), 404)
      })
    })

    describe('attachments', () => {
      it('cannot list, add or delete attachments of B', async () => {
        const onTicket = { ...inA, ticketId: B.ticket }

        await expectRefused(await call(ALICE, attachmentList.GET, 'GET', onTicket), 404)
        await expectRefused(
          await call(ALICE, attachmentList.POST, 'POST', onTicket, {
            attachments: [
              {
                filename: 'a.txt',
                originalName: 'a.txt',
                mimeType: 'text/plain',
                size: 1,
                url: '/uploads/a.txt',
              },
            ],
          }),
          404,
        )
        await expectRefused(
          await call(ALICE, attachmentItem.DELETE, 'DELETE', {
            ...onTicket,
            attachmentId: B.attachment,
          }),
          404,
        )
        await expectRefused(
          await call(ALICE, attachmentItem.DELETE, 'DELETE', {
            ...inA,
            ticketId: A.ticket,
            attachmentId: B.attachment,
          }),
          404,
        )
      })
    })

    describe('links', () => {
      it('cannot list, create, change or delete links of B', async () => {
        await expectRefused(
          await call(ALICE, linkList.GET, 'GET', { ...inA, ticketId: B.ticket }),
          404,
        )
        await expectRefused(
          await call(
            ALICE,
            linkList.POST,
            'POST',
            { ...inA, ticketId: A.ticket },
            { linkType: 'blocks', targetTicketId: B.ticket },
          ),
          400,
        )
        const viaOwnTicket = { ...inA, ticketId: A.ticket, linkId: B.link }
        await expectRefused(
          await call(ALICE, linkItem.PATCH, 'PATCH', viaOwnTicket, { linkType: 'blocks' }),
          404,
        )
        await expectRefused(await call(ALICE, linkItem.DELETE, 'DELETE', viaOwnTicket), 404)
        expect(
          await db.ticketLink.count({
            where: { OR: [{ fromTicketId: B.ticket }, { toTicketId: B.ticket }] },
          }),
        ).toBe(1)
      })
    })

    describe('sprints', () => {
      it('cannot read, edit, start or delete a sprint of B', async () => {
        const params = { ...inA, sprintId: B.sprint }

        await expectRefused(await call(ALICE, sprintItem.GET, 'GET', params), 404)
        await expectRefused(
          await call(ALICE, sprintItem.PATCH, 'PATCH', params, { name: 'taken' }),
          404,
        )
        await expectRefused(await call(ALICE, sprintStart.POST, 'POST', params, {}), 404)
        await expectRefused(await call(ALICE, sprintItem.DELETE, 'DELETE', params), 404)
      })
    })

    describe('columns', () => {
      it('cannot rename or delete a column of B', async () => {
        const params = { ...inA, columnId: B.column }

        await expectRefused(
          await call(ALICE, columnItem.PATCH, 'PATCH', params, { name: 'taken' }),
          404,
        )
        await expectRefused(await call(ALICE, columnItem.DELETE, 'DELETE', params), 404)
      })
    })

    describe('labels', () => {
      it('cannot read, rename or delete a label of B', async () => {
        const params = { ...inA, labelId: B.label }

        await expectRefused(await call(ALICE, labelItem.GET, 'GET', params), 404)
        await expectRefused(
          await call(ALICE, labelItem.PATCH, 'PATCH', params, { name: 'taken' }),
          404,
        )
        await expectRefused(await call(ALICE, labelItem.DELETE, 'DELETE', params), 404)
      })
    })

    describe('roles', () => {
      it('cannot read, edit or delete a role of B', async () => {
        const params = { ...inA, roleId: B.memberRole }

        await expectRefused(await call(ALICE, roleItem.GET, 'GET', params), 404)
        await expectRefused(
          await call(ALICE, roleItem.PATCH, 'PATCH', params, { name: 'taken' }),
          404,
        )
        await expectRefused(await call(ALICE, roleItem.DELETE, 'DELETE', params), 404)
      })
    })

    describe('members', () => {
      it('cannot read, change or remove a member of B', async () => {
        const params = { ...inA, memberId: B.member }

        await expectRefused(await call(ALICE, memberItem.GET, 'GET', params), 404)
        await expectRefused(await call(ALICE, memberItem.PATCH, 'PATCH', params, {}), 404)
        await expectRefused(
          await call(ALICE, memberItem.PATCH, 'PATCH', params, { roleId: A.memberRole }),
          404,
        )
        await expectRefused(await call(ALICE, memberItem.DELETE, 'DELETE', params), 404)
      })

      it("cannot add a member to A with one of B's roles", async () => {
        const result = await call(ALICE, memberList.POST, 'POST', inA, {
          userId: OUTSIDER.id,
          roleId: B.ownerRole,
        })

        await expectRefused(result, 400)
        expect(await db.projectMember.count({ where: { userId: OUTSIDER.id } })).toBe(0)
      })
    })
  })

  describe('a signed-in user who is in neither project', () => {
    const inB = { projectId: B.key }
    const onTicket = { ...inB, ticketId: B.ticket }

    it.each([
      ['project', projectItem.GET, inB],
      ['ticket list', ticketList.GET, inB],
      ['ticket search', ticketSearch.GET, inB],
      ['ticket', ticketItem.GET, onTicket],
      ['activity', activityList.GET, onTicket],
      ['comments', commentList.GET, onTicket],
      ['comment', commentItem.GET, { ...onTicket, commentId: B.comment }],
      ['attachments', attachmentList.GET, onTicket],
      ['links', linkList.GET, onTicket],
      ['sprints', sprintList.GET, inB],
      ['sprint', sprintItem.GET, { ...inB, sprintId: B.sprint }],
      ['labels', labelList.GET, inB],
      ['label', labelItem.GET, { ...inB, labelId: B.label }],
      ['roles', roleList.GET, inB],
      ['role', roleItem.GET, { ...inB, roleId: B.ownerRole }],
      ['members', memberList.GET, inB],
      ['member', memberItem.GET, { ...inB, memberId: B.member }],
      ['event stream', projectEventsRoute.GET, inB],
    ] as Array<[string, Handler, Record<string, string>]>)(
      'cannot read B: %s',
      async (_name, handler, params) => {
        const result = await call(OUTSIDER, handler, 'GET', params, undefined, `?q=${SECRET}`)

        await expectRefused(result, 403)
      },
    )

    it('cannot write to B', async () => {
      await expectRefused(
        await call(OUTSIDER, ticketList.POST, 'POST', inB, { title: 't', columnId: B.column }),
        403,
      )
      await expectRefused(
        await call(OUTSIDER, ticketItem.PATCH, 'PATCH', onTicket, { title: 'taken' }),
        403,
      )
      await expectRefused(await call(OUTSIDER, ticketItem.DELETE, 'DELETE', onTicket), 403)
      await expectRefused(
        await call(OUTSIDER, commentList.POST, 'POST', onTicket, { content: 'hi' }),
        403,
      )
      await expectRefused(
        await call(OUTSIDER, commentItem.DELETE, 'DELETE', { ...onTicket, commentId: B.comment }),
        403,
      )
    })

    it('gets no member details from a member update that changes nothing', async () => {
      const result = await call(
        OUTSIDER,
        memberItem.PATCH,
        'PATCH',
        { ...inB, memberId: B.member },
        {},
      )

      expect(result.text).not.toContain(BOB.username)
      await expectRefused(result, 403)
    })

    it('cannot remove a member of B', async () => {
      const result = await call(OUTSIDER, memberItem.DELETE, 'DELETE', {
        ...inB,
        memberId: B.member,
      })

      await expectRefused(result, 403)
    })
  })

  describe('a former member of B', () => {
    it('cannot delete the attachment they once uploaded there', async () => {
      const result = await call(FORMER, attachmentItem.DELETE, 'DELETE', {
        projectId: B.key,
        ticketId: B.ticket,
        attachmentId: B.attachment,
      })

      await expectRefused(result, 403)
    })
  })
})
