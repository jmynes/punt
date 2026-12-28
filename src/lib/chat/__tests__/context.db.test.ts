/**
 * Integration tests for what the chat assistant is told about projects,
 * tickets and users (real test database).
 *
 * The context ids come from the request body, so the prompt builder and the
 * chat tools must only use data from projects the asking user can see.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { buildSystemPrompt } from '../context'
import { executeTool } from '../executor'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/** Appears in everything that belongs to the private project. */
const SECRET = 'chatctx-secret'

const OWNER = { id: 'chatctx-owner', isSystemAdmin: false }
const COLLEAGUE = { id: 'chatctx-colleague', isSystemAdmin: false }
const OUTSIDER = { id: 'chatctx-outsider', isSystemAdmin: false }
const ADMIN = { id: 'chatctx-admin', isSystemAdmin: true }

const PRIVATE = { id: 'chatctx-private', key: 'CHATP' }
const SHARED = { id: 'chatctx-shared', key: 'CHATS' }
const OUTSIDE = { id: 'chatctx-outside', key: 'CHATO' }
const PRIVATE_TICKET = `${PRIVATE.key}-1`

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [PRIVATE.id, SHARED.id, OUTSIDE.id] } } })
  await db.user.deleteMany({
    where: { id: { in: [OWNER.id, COLLEAGUE.id, OUTSIDER.id, ADMIN.id] } },
  })
}

async function seedProject(project: { id: string; key: string }, name: string, members: string[]) {
  await db.project.create({
    data: { id: project.id, key: project.key, name, description: `${name} description` },
  })
  await db.role.create({
    data: {
      id: `${project.id}-role`,
      name: 'Member',
      projectId: project.id,
      // The tools that write check the same permissions as the API
      permissions: ['tickets.create', 'tickets.manage_own'],
    },
  })
  await db.projectMember.createMany({
    data: members.map((userId) => ({
      userId,
      projectId: project.id,
      roleId: `${project.id}-role`,
    })),
  })
  await db.column.create({
    data: { id: `${project.id}-col`, name: 'To Do', order: 0, projectId: project.id },
  })
}

beforeAll(async () => {
  await cleanup()
  await db.user.createMany({
    data: [
      {
        id: OWNER.id,
        username: 'chatctx-owner',
        name: 'Chatctx Owner',
        email: 'owner@chatctx.test',
      },
      { id: COLLEAGUE.id, username: 'chatctx-colleague', name: 'Chatctx Colleague' },
      { id: OUTSIDER.id, username: 'chatctx-outsider', name: 'Chatctx Outsider' },
      { id: ADMIN.id, username: 'chatctx-admin', name: 'Chatctx Admin', isSystemAdmin: true },
    ],
  })
  // PRIVATE: only the owner. SHARED: owner and colleague. OUTSIDE: only the outsider.
  await seedProject(PRIVATE, `${SECRET} project`, [OWNER.id])
  await seedProject(SHARED, 'Shared project', [OWNER.id, COLLEAGUE.id])
  await seedProject(OUTSIDE, 'Outside project', [OUTSIDER.id])
  await db.label.create({
    data: { name: `${SECRET} label`, color: '#112233', projectId: PRIVATE.id },
  })
  await db.ticket.createMany({
    data: [
      {
        id: 'chatctx-private-ticket',
        number: 1,
        order: 0,
        title: `${SECRET} ticket`,
        description: `${SECRET} description`,
        projectId: PRIVATE.id,
        columnId: `${PRIVATE.id}-col`,
        assigneeId: OWNER.id,
      },
      {
        id: 'chatctx-shared-ticket',
        number: 1,
        order: 0,
        title: 'Shared ticket',
        projectId: SHARED.id,
        columnId: `${SHARED.id}-col`,
        assigneeId: OWNER.id,
      },
    ],
  })
})

afterAll(cleanup)

describe('buildSystemPrompt', () => {
  it('tells a member about their project and ticket (control)', async () => {
    const prompt = await buildSystemPrompt(
      { projectId: PRIVATE.id, ticketKey: PRIVATE_TICKET, referencedTickets: [PRIVATE_TICKET] },
      OWNER,
    )

    expect(prompt).toContain(`${SECRET} project`)
    expect(prompt).toContain(`${SECRET} ticket`)
    expect(prompt).toContain(`${SECRET} label`)
  })

  it('leaves out a project the user is not a member of', async () => {
    const prompt = await buildSystemPrompt({ projectId: PRIVATE.id }, OUTSIDER)

    expect(prompt).not.toContain(SECRET)
    expect(prompt).not.toContain(PRIVATE.key)
  })

  it('leaves out the current ticket when it is in a project the user is not a member of', async () => {
    const prompt = await buildSystemPrompt({ ticketKey: PRIVATE_TICKET }, OUTSIDER)

    expect(prompt).not.toContain(SECRET)
  })

  it('leaves out referenced tickets from projects the user is not a member of', async () => {
    const prompt = await buildSystemPrompt({ referencedTickets: [PRIVATE_TICKET] }, OUTSIDER)

    expect(prompt).not.toContain(SECRET)
  })

  it('says nothing about a mentioned user who shares no project with the asker', async () => {
    const prompt = await buildSystemPrompt({ mentionedUsers: ['Chatctx Owner'] }, OUTSIDER)

    expect(prompt).not.toContain('owner@chatctx.test')
    expect(prompt).not.toContain('Shared ticket')
    expect(prompt).not.toContain(SECRET)
  })

  it('lists only the tickets of shared projects for a mentioned colleague', async () => {
    const prompt = await buildSystemPrompt({ mentionedUsers: ['Chatctx Owner'] }, COLLEAGUE)

    expect(prompt).toContain('Shared ticket')
    expect(prompt).toContain('Assigned tickets: 1')
    expect(prompt).not.toContain(SECRET)
  })

  it("leaves a mentioned colleague's email address out of the prompt", async () => {
    // What is in the prompt can be asked for in the chat
    const prompt = await buildSystemPrompt({ mentionedUsers: ['Chatctx Owner'] }, COLLEAGUE)

    expect(prompt).toContain('### @Chatctx Owner')
    expect(prompt).not.toContain('owner@chatctx.test')
    expect(prompt).not.toContain('Email:')
  })

  it("still tells a user their own email address, and a system admin anyone's", async () => {
    const own = await buildSystemPrompt({ mentionedUsers: ['Chatctx Owner'] }, OWNER)
    const admin = await buildSystemPrompt({ mentionedUsers: ['Chatctx Owner'] }, ADMIN)

    expect(own).toContain('Email: owner@chatctx.test')
    expect(admin).toContain('Email: owner@chatctx.test')
  })

  it('gives a system admin every project, like the project list does', async () => {
    const prompt = await buildSystemPrompt(
      { projectId: PRIVATE.id, ticketKey: PRIVATE_TICKET, mentionedUsers: ['Chatctx Owner'] },
      ADMIN,
    )

    expect(prompt).toContain(`${SECRET} project`)
    expect(prompt).toContain(`${SECRET} ticket`)
    expect(prompt).toContain('Assigned tickets: 2')
  })
})

describe('chat tools', () => {
  it('do not read a project the user is not a member of', async () => {
    const results = await Promise.all([
      executeTool('get_ticket', { key: PRIVATE_TICKET }, OUTSIDER.id),
      executeTool('list_tickets', { projectKey: PRIVATE.key }, OUTSIDER.id),
      executeTool('get_project', { key: PRIVATE.key }, OUTSIDER.id),
      executeTool('list_labels', { projectKey: PRIVATE.key }, OUTSIDER.id),
      executeTool('list_sprints', { projectKey: PRIVATE.key }, OUTSIDER.id),
      executeTool('list_projects', {}, OUTSIDER.id),
      executeTool('update_ticket', { key: PRIVATE_TICKET, title: 'taken' }, OUTSIDER.id),
      executeTool('create_ticket', { projectKey: PRIVATE.key, title: 'new' }, OUTSIDER.id),
    ])

    for (const result of results) {
      expect(result.result).not.toContain(SECRET)
    }
    expect(await db.ticket.count({ where: { projectId: PRIVATE.id } })).toBe(1)
    const ticket = await db.ticket.findUnique({ where: { id: 'chatctx-private-ticket' } })
    expect(ticket?.title).toBe(`${SECRET} ticket`)
  })

  it("do not attach a new ticket to a parent in someone else's project", async () => {
    const created = await executeTool(
      'create_ticket',
      { projectKey: OUTSIDE.key, title: 'Child', parent: PRIVATE_TICKET },
      OUTSIDER.id,
    )

    expect(created.success).toBe(true)
    const child = await db.ticket.findFirst({
      where: { projectId: OUTSIDE.id, title: 'Child' },
      select: { parentId: true, number: true },
    })
    expect(child?.parentId).toBeNull()

    const shown = await executeTool(
      'get_ticket',
      { key: `${OUTSIDE.key}-${child?.number}` },
      OUTSIDER.id,
    )
    expect(shown.result).not.toContain(SECRET)
  })
})
