/**
 * The chat tools act for the user who is chatting (real test database).
 *
 * A tool must not do what that user could not do through the API:
 *   create_ticket needs `tickets.create` (POST /api/projects/<key>/tickets)
 *   update_ticket needs `tickets.manage_any`, or `tickets.manage_own` for a
 *     ticket the user created (PATCH /api/projects/<key>/tickets/<id>)
 * The read tools need project membership, as the read routes do.
 * A system admin sees and may change every project, member or not
 * (`visibleProjectsWhere`, `requireMembership`), through the tools as through
 * the API.
 *
 * A tool that writes also does what the route does besides the write: the
 * project's open boards are told (`ticket.created`, `ticket.updated`,
 * `ticket.moved`) and the ticket's activity timeline gets its entries.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { projectEvents, type TicketEvent } from '@/lib/events'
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
/** A system admin who is not a member of the project. */
const ADMIN = 'chatperm-admin'
const USERS = [CHATTER, SOMEONE, OUTSIDER, ADMIN]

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
    data: USERS.map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: id === ADMIN,
    })),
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
const ticketByNumber = (number: number) =>
  db.ticket.findUniqueOrThrow({
    where: { projectId_number: { projectId: PROJECT.id, number } },
  })
const activity = (ticketId: string) =>
  db.ticketActivity.findMany({ where: { ticketId }, orderBy: { field: 'asc' } })

/** What a board that has the project open would receive. */
let events: TicketEvent[] = []
let stopListening = () => {}

beforeEach(async () => {
  await seed()
  events = []
  stopListening = projectEvents.subscribeToProject(PROJECT.id, (event) => {
    events.push(event as TicketEvent)
  })
})

afterEach(() => {
  stopListening()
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

describe('create_ticket does what POST /tickets does', () => {
  const input = { projectKey: PROJECT.key, title: 'Made by the chat tool' }

  it('tells the open boards and writes the "created" activity entry', async () => {
    await grant(CHATTER, ['tickets.create'])

    const result = await executeTool('create_ticket', input, CHATTER)

    expect(result.success).toBe(true)
    const created = await ticketByNumber(3)
    expect(events).toEqual([
      expect.objectContaining({
        type: 'ticket.created',
        projectId: PROJECT.id,
        ticketId: created.id,
        userId: CHATTER,
      }),
    ])
    // No tab made this change itself: every tab, the chatting one too, must fetch the ticket
    expect(events[0].tabId).toBeUndefined()
    expect(await activity(created.id)).toEqual([
      expect.objectContaining({ action: 'created', userId: CHATTER, agentId: null }),
    ])
  })

  it('attributes the ticket and its activity to the agent whose API key made the request', async () => {
    await grant(CHATTER, ['tickets.create'])
    const agent = await db.agent.create({
      data: { name: 'Chat agent', apiKeyHash: 'chatperm-agent-key-hash', ownerId: CHATTER },
    })

    await executeTool('create_ticket', input, CHATTER, { agentId: agent.id, agentName: agent.name })

    const created = await ticketByNumber(3)
    expect(created).toMatchObject({
      creatorId: CHATTER,
      createdByAgentId: agent.id,
      createdByAgentName: 'Chat agent',
    })
    expect(await activity(created.id)).toEqual([
      expect.objectContaining({ action: 'created', agentId: agent.id, agentName: 'Chat agent' }),
    ])
  })

  it('records the sprint the ticket starts in, as the ticket API does', async () => {
    await grant(CHATTER, ['tickets.create'])
    const sprint = await db.sprint.create({
      data: { name: 'Sprint 1', number: 1, projectId: PROJECT.id, status: 'active' },
    })

    await executeTool('create_ticket', { ...input, sprint: 'sprint 1' }, CHATTER)

    const created = await ticketByNumber(3)
    expect(created.sprintId).toBe(sprint.id)
    expect(await db.ticketSprintHistory.findMany({ where: { ticketId: created.id } })).toEqual([
      expect.objectContaining({ sprintId: sprint.id, entryType: 'added' }),
    ])
  })

  it('refuses what the ticket API refuses: a subtask under a subtask', async () => {
    await grant(CHATTER, ['tickets.create'])
    await db.ticket.update({ where: { id: THEIRS }, data: { type: 'subtask' } })

    const result = await executeTool('create_ticket', { ...input, parent: 'CHATPERM-1' }, CHATTER)

    expect(result).toEqual({ success: false, result: 'Subtasks cannot have subtasks' })
    expect(await ticketCount()).toBe(2)
    expect(events).toEqual([])
  })

  it('announces nothing when the ticket is refused', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    await executeTool('create_ticket', input, CHATTER)

    expect(events).toEqual([])
  })
})

describe('update_ticket does what PATCH /tickets/<id> does', () => {
  it('a status change: tells the open boards the ticket moved, and logs the changes as one group', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    const result = await executeTool(
      'update_ticket',
      { key: 'CHATPERM-1', title: 'Edited by the chat tool', column: 'Done' },
      CHATTER,
    )

    expect(result.success).toBe(true)
    expect(events).toEqual([
      expect.objectContaining({
        type: 'ticket.moved',
        projectId: PROJECT.id,
        ticketId: THEIRS,
        userId: CHATTER,
      }),
    ])
    const entries = await activity(THEIRS)
    expect(entries).toEqual([
      // A ticket moved to Done is resolved, as through the ticket API
      expect.objectContaining({
        action: 'resolution_changed',
        field: 'resolution',
        oldValue: null,
        newValue: 'Done',
      }),
      expect.objectContaining({ action: 'moved', field: 'status', userId: CHATTER }),
      expect.objectContaining({
        action: 'updated',
        field: 'title',
        oldValue: 'Ticket 1',
        newValue: 'Edited by the chat tool',
      }),
    ])
    // The column is stored the way the timeline renders it
    expect(JSON.parse(entries[1].oldValue ?? '')).toMatchObject({ name: 'To Do' })
    expect(JSON.parse(entries[1].newValue ?? '')).toMatchObject({ name: 'Done' })
    expect(entries[0].groupId).toBeTruthy()
    expect(entries[1].groupId).toBe(entries[0].groupId)
    expect(entries[2].groupId).toBe(entries[0].groupId)
    expect(await ticket(THEIRS)).toMatchObject({ columnId: DONE, resolution: 'Done' })
  })

  it('an edit that moves nothing: ticket.updated and one activity entry', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    await executeTool('update_ticket', { key: 'CHATPERM-1', priority: 'high' }, CHATTER)

    expect(events.map((event) => event.type)).toEqual(['ticket.updated'])
    expect(await activity(THEIRS)).toEqual([
      expect.objectContaining({
        action: 'priority_changed',
        field: 'priority',
        oldValue: 'medium',
        newValue: 'high',
        groupId: null,
      }),
    ])
  })

  it('logs an assignment and a sprint change the way the ticket API does', async () => {
    await grant(CHATTER, ['tickets.manage_any'])
    await grant(SOMEONE, [])
    await db.sprint.create({
      data: { name: 'Sprint 1', number: 1, projectId: PROJECT.id, status: 'active' },
    })

    await executeTool(
      'update_ticket',
      { key: 'CHATPERM-2', assignee: SOMEONE, sprint: 'Sprint 1' },
      CHATTER,
    )

    expect(events.map((event) => event.type)).toEqual(['ticket.sprint_changed'])
    expect(await activity(MINE)).toEqual([
      // The assignee by id (the timeline looks the user up), the sprint by name
      expect.objectContaining({
        action: 'assigned',
        field: 'assignee',
        oldValue: null,
        newValue: SOMEONE,
      }),
      expect.objectContaining({
        action: 'sprint_changed',
        field: 'sprint',
        oldValue: null,
        newValue: 'Sprint 1',
      }),
    ])
  })

  it('attributes the activity to the agent whose API key made the request', async () => {
    await grant(CHATTER, ['tickets.manage_any'])

    await executeTool('update_ticket', { key: 'CHATPERM-1', priority: 'low' }, CHATTER, {
      agentId: 'agent-7',
      agentName: 'Chat agent',
    })

    expect(await activity(THEIRS)).toEqual([
      expect.objectContaining({ userId: CHATTER, agentId: 'agent-7', agentName: 'Chat agent' }),
    ])
  })

  it('writes and announces nothing when nothing changes or the edit is refused', async () => {
    await grant(CHATTER, ['tickets.create', 'tickets.manage_own'])

    // Somebody else's ticket, and the user's own ticket with the values it already has
    await executeTool('update_ticket', { key: 'CHATPERM-1', priority: 'high' }, CHATTER)
    await executeTool('update_ticket', { key: 'CHATPERM-2', title: 'Ticket 2' }, CHATTER)

    expect(events).toEqual([])
    expect(await activity(THEIRS)).toEqual([])
    expect(await activity(MINE)).toEqual([])
  })
})

describe('a system admin who is not a member of the project', () => {
  it('reads the project through every read tool', async () => {
    const key = { projectKey: PROJECT.key }

    expect((await executeTool('list_projects', {}, ADMIN)).result).toContain('CHATPERM')
    expect((await executeTool('get_project', { key: PROJECT.key }, ADMIN)).result).toContain(
      'Chat tools',
    )
    expect((await executeTool('list_tickets', key, ADMIN)).result).toContain('CHATPERM-1')
    expect((await executeTool('get_ticket', { key: 'CHATPERM-1' }, ADMIN)).result).toContain(
      'Ticket 1',
    )
    expect((await executeTool('list_sprints', key, ADMIN)).success).toBe(true)
    expect((await executeTool('list_labels', key, ADMIN)).success).toBe(true)
  })

  it('creates and edits tickets, as through the API', async () => {
    const created = await executeTool(
      'create_ticket',
      { projectKey: PROJECT.key, title: 'Made by an admin' },
      ADMIN,
    )
    const edited = await executeTool(
      'update_ticket',
      { key: 'CHATPERM-1', title: 'Edited by an admin' },
      ADMIN,
    )

    expect(created).toEqual({
      success: true,
      result: 'Created ticket CHATPERM-3: Made by an admin',
    })
    expect(edited.success).toBe(true)
    expect(await ticket(THEIRS)).toMatchObject({ title: 'Edited by an admin' })
    expect(events.map((event) => event.type)).toEqual(['ticket.created', 'ticket.updated'])
  })

  it('still sees nothing as an ordinary user who is not a member', async () => {
    expect((await executeTool('list_projects', {}, OUTSIDER)).result).toBe('No projects found')
    expect((await executeTool('get_project', { key: PROJECT.key }, OUTSIDER)).success).toBe(false)
    expect((await executeTool('list_sprints', { projectKey: PROJECT.key }, OUTSIDER)).success).toBe(
      false,
    )
    expect((await executeTool('list_labels', { projectKey: PROJECT.key }, OUTSIDER)).success).toBe(
      false,
    )
  })

  it('refuses a user whose account was disabled while the conversation was running', async () => {
    await grant(CHATTER, ['tickets.create'])
    await db.user.update({ where: { id: CHATTER }, data: { isActive: false } })

    const result = await executeTool(
      'create_ticket',
      { projectKey: PROJECT.key, title: 'Too late' },
      CHATTER,
    )

    expect(result.success).toBe(false)
    expect(await ticketCount()).toBe(2)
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

describe('what the model sends is checked before a tool runs', () => {
  // biome-ignore lint/suspicious/noExplicitAny: deliberately not what the types allow
  const run = (tool: any, input: any) => executeTool(tool, input, CHATTER)

  beforeEach(() => grant(CHATTER, ['tickets.create', 'tickets.manage_any']))

  it.each([
    ['create_ticket', { title: 'No project' }, /projectKey/],
    ['create_ticket', { projectKey: PROJECT.key, title: 'x', type: 'feature' }, /type/],
    ['create_ticket', { projectKey: PROJECT.key, title: 'x', columnId: DONE }, /columnId/],
    ['update_ticket', { key: 42 }, /key/],
    ['update_ticket', { key: 'CHATPERM-1', storyPoints: 'many' }, /storyPoints/],
    ['list_tickets', { projectKey: PROJECT.key, limit: -1 }, /limit/],
  ])('%s refuses %j', async (tool, input, problem) => {
    const { success, result } = await run(tool, input)
    expect(success).toBe(false)
    expect(result).toContain(`Invalid input for ${tool}`)
    expect(result).toMatch(problem)
    expect(await ticketCount()).toBe(2)
    expect(events).toEqual([])
  })

  it.each(['delete_project', 'constructor'])('there is no tool %s', async (tool) => {
    expect(await run(tool, {})).toEqual({ success: false, result: `Unknown tool: ${tool}` })
  })

  it('takes null for a field the ticket should not have', async () => {
    const created = await run('create_ticket', {
      projectKey: PROJECT.key,
      title: 'Nulls',
      assignee: null,
      sprint: null,
    })
    expect(created.success).toBe(true)
    expect((await run('update_ticket', { key: 'CHATPERM-3', assignee: null })).success).toBe(true)
  })

  it('an unexpected error is logged, not shown', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const query = vi
      .spyOn(db.project, 'findFirst')
      .mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.5:5432'))

    expect(await run('get_project', { key: PROJECT.key })).toEqual({
      success: false,
      result: 'Error: the tool failed unexpectedly',
    })
    expect(log).toHaveBeenCalled()
    query.mockRestore()
    log.mockRestore()
  })
})
