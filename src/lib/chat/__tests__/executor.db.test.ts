/**
 * The chat tools act for the user who is chatting (real test database).
 *
 * A tool must not do what that user could not do through the API:
 *   create_ticket needs `tickets.create` (POST /api/projects/<key>/tickets)
 *   update_ticket needs `tickets.manage_any`, or `tickets.manage_own` for a
 *     ticket the user created (PATCH /api/projects/<key>/tickets/<id>)
 * The read tools need project membership, as the read routes do.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import type { Permission } from '@/lib/permissions'

vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }))
vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))

import { executeTool } from '../executor'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PROJECT = { id: 'chatperm-project', key: 'CHATPERM' }
const TODO = 'chatperm-col-todo'
const DONE = 'chatperm-col-done'

const CHATTER = 'chatperm-chatter'
const SOMEONE = 'chatperm-someone'
const OUTSIDER = 'chatperm-outsider'
const USERS = [CHATTER, SOMEONE, OUTSIDER]

/** Ticket 1 was created by somebody else, ticket 2 by the chatting user. */
const THEIRS = 'chatperm-ticket-1'
const MINE = 'chatperm-ticket-2'

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
}

async function grant(userId: string, permissions: Permission[]) {
  const role = await db.role.create({
    data: { name: `role of ${userId}`, projectId: PROJECT.id, position: 5, permissions },
  })
  await db.projectMember.create({ data: { userId, projectId: PROJECT.id, roleId: role.id } })
}

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
  await db.project.create({
    data: { id: PROJECT.id, name: 'Chat tools', key: PROJECT.key, nextTicketNumber: 3 },
  })
  await db.column.createMany({
    data: [
      { id: TODO, name: 'To Do', order: 0, projectId: PROJECT.id },
      { id: DONE, name: 'Done', order: 1, projectId: PROJECT.id },
    ],
  })
  await db.ticket.createMany({
    data: [
      { id: THEIRS, number: 1, creatorId: SOMEONE },
      { id: MINE, number: 2, creatorId: CHATTER },
    ].map((t) => ({
      ...t,
      title: `Ticket ${t.number}`,
      order: t.number,
      projectId: PROJECT.id,
      columnId: TODO,
    })),
  })
}

const ticket = (id: string) => db.ticket.findUniqueOrThrow({ where: { id } })
const ticketCount = () => db.ticket.count({ where: { projectId: PROJECT.id } })

beforeEach(async () => {
  await seed()
})

afterAll(async () => {
  await cleanup()
})

describe('create_ticket', () => {
  const input = { projectKey: PROJECT.key, title: 'Made by the chat tool' }

  it('refuses a member who may not create tickets', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    const result = await executeTool('create_ticket', input, CHATTER)

    expect(result).toEqual({
      success: false,
      result: 'You do not have permission to create tickets in CHATPERM',
    })
    expect(await ticketCount()).toBe(2)
  })

  it('creates the ticket for a member with tickets.create', async () => {
    await grant(CHATTER, ['tickets.create'])

    const result = await executeTool('create_ticket', input, CHATTER)

    expect(result).toEqual({
      success: true,
      result: 'Created ticket CHATPERM-3: Made by the chat tool',
    })
    expect(await ticketCount()).toBe(3)
  })

  it('does not tell a non-member whether the project exists', async () => {
    const result = await executeTool('create_ticket', input, OUTSIDER)

    expect(result).toEqual({
      success: false,
      result: 'Project CHATPERM not found or access denied',
    })
    expect(await ticketCount()).toBe(2)
  })
})

describe('update_ticket', () => {
  const edit = (key: string) => ({ key, title: 'Edited by the chat tool', column: 'Done' })
  const refused = (key: string) => ({
    success: false,
    result: `You do not have permission to edit ${key}`,
  })

  it('refuses a member with no ticket permissions', async () => {
    // The default Viewer role
    await grant(CHATTER, [])

    expect(await executeTool('update_ticket', edit('CHATPERM-1'), CHATTER)).toEqual(
      refused('CHATPERM-1'),
    )
    expect(await executeTool('update_ticket', edit('CHATPERM-2'), CHATTER)).toEqual(
      refused('CHATPERM-2'),
    )
    expect(await ticket(THEIRS)).toMatchObject({ title: 'Ticket 1', columnId: TODO })
    expect(await ticket(MINE)).toMatchObject({ title: 'Ticket 2', columnId: TODO })
  })

  it('with tickets.manage_own, edits the user’s own ticket but not somebody else’s', async () => {
    await grant(CHATTER, ['tickets.create', 'tickets.manage_own'])

    expect(await executeTool('update_ticket', edit('CHATPERM-1'), CHATTER)).toEqual(
      refused('CHATPERM-1'),
    )
    expect((await executeTool('update_ticket', edit('CHATPERM-2'), CHATTER)).success).toBe(true)
    expect(await ticket(THEIRS)).toMatchObject({ title: 'Ticket 1', columnId: TODO })
    expect(await ticket(MINE)).toMatchObject({ title: 'Edited by the chat tool', columnId: DONE })
  })

  it('with tickets.manage_any, edits any ticket', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    expect((await executeTool('update_ticket', edit('CHATPERM-1'), CHATTER)).success).toBe(true)
    expect(await ticket(THEIRS)).toMatchObject({ title: 'Edited by the chat tool', columnId: DONE })
  })

  it('does not tell a non-member whether the ticket exists', async () => {
    expect(await executeTool('update_ticket', edit('CHATPERM-1'), OUTSIDER)).toEqual({
      success: false,
      result: 'Ticket CHATPERM-1 not found or access denied',
    })
    expect(await ticket(THEIRS)).toMatchObject({ title: 'Ticket 1' })
  })
})

describe('the read tools', () => {
  it('work for a member with no permissions, and not for a non-member', async () => {
    await grant(CHATTER, [])

    const listed = await executeTool('list_tickets', { projectKey: PROJECT.key }, CHATTER)
    const fetched = await executeTool('get_ticket', { key: 'CHATPERM-1' }, CHATTER)
    const refused = await executeTool('get_ticket', { key: 'CHATPERM-1' }, OUTSIDER)

    expect(listed.result).toContain('CHATPERM-1')
    expect(fetched.result).toContain('Ticket 1')
    expect(refused).toEqual({
      success: false,
      result: 'Ticket CHATPERM-1 not found or access denied',
    })
  })
})
