/**
 * The git hook endpoint acts for the owner of the API key it is called with
 * (real test database; only the request headers are mocked).
 *
 * Closing or starting a ticket from a commit message edits the ticket, so it
 * needs what `PATCH /api/projects/<key>/tickets/<id>` needs: `tickets.manage_any`,
 * or `tickets.manage_own` for a ticket the key's owner created. A reference
 * changes nothing and is open to any member.
 */

import { createHash } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import type { Permission } from '@/lib/permissions'

const request = vi.hoisted(() => ({ apiKey: '' }))

vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers(request.apiKey ? { 'X-API-Key': request.apiKey } : {})),
}))
vi.mock('@/lib/auth', () => ({ auth: vi.fn(async () => null) }))

import { POST } from '../route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PROJECT = { id: 'ghperm-project', key: 'GHPERM' }
const TODO = 'ghperm-col-todo'
const IN_PROGRESS = 'ghperm-col-progress'
const DONE = 'ghperm-col-done'

const COMMITTER = 'ghperm-committer'
const SOMEONE = 'ghperm-someone'
const OUTSIDER = 'ghperm-outsider'
const ADMIN = 'ghperm-admin'
const USERS = [COMMITTER, SOMEONE, OUTSIDER, ADMIN]

/** Ticket 1 was created by somebody else, ticket 2 by the committer. */
const THEIRS = 'ghperm-ticket-1'
const MINE = 'ghperm-ticket-2'

const keyOf = (userId: string) => `mcp_${createHash('sha256').update(userId).digest('hex')}`
const hashed = (key: string) => createHash('sha256').update(key).digest('hex')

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
      mcpApiKey: hashed(keyOf(id)),
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Git hook', key: PROJECT.key } })
  await db.column.createMany({
    data: [
      { id: TODO, name: 'To Do', order: 0, projectId: PROJECT.id },
      { id: IN_PROGRESS, name: 'In Progress', order: 1, projectId: PROJECT.id },
      { id: DONE, name: 'Done', order: 2, projectId: PROJECT.id },
    ],
  })
  await db.ticket.createMany({
    data: [
      { id: THEIRS, number: 1, creatorId: SOMEONE },
      { id: MINE, number: 2, creatorId: COMMITTER },
    ].map((t) => ({
      ...t,
      title: `Ticket ${t.number}`,
      order: t.number,
      projectId: PROJECT.id,
      columnId: TODO,
    })),
  })
}

async function push(userId: string, message: string, dryRun = false) {
  request.apiKey = keyOf(userId)
  const response = await POST(
    new Request('http://localhost/api/integrations/git-hook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commits: [{ message, sha: 'abc1234def' }], dryRun }),
    }),
  )
  const body = await response.json()
  return { status: response.status, updates: body.updates as Array<Record<string, unknown>> }
}

const columnOf = async (ticketId: string) =>
  (await db.ticket.findUniqueOrThrow({ where: { id: ticketId } })).columnId

beforeEach(async () => {
  await seed()
})

afterAll(async () => {
  await cleanup()
})

describe('POST /api/integrations/git-hook', () => {
  it.each([
    ['close', 'fixes GHPERM-1'],
    ['in_progress', 'wip GHPERM-1'],
  ])('refuses to %s a ticket for a member who may not edit it', async (action, message) => {
    // The default Viewer role: a member with no permissions
    await grant(COMMITTER, [])

    const { status, updates } = await push(COMMITTER, message)

    expect(status).toBe(200)
    expect(updates).toEqual([
      {
        ticketKey: 'GHPERM-1',
        action,
        success: false,
        message: 'No permission to update ticket GHPERM-1',
        ticketId: THEIRS,
      },
    ])
    expect(await columnOf(THEIRS)).toBe(TODO)
  })

  it('reports the same refusal in a dry run', async () => {
    await grant(COMMITTER, [])

    const { updates } = await push(COMMITTER, 'fixes GHPERM-1', true)

    expect(updates[0]).toMatchObject({
      success: false,
      message: expect.stringMatching(/^No permission/),
    })
  })

  it('with tickets.manage_own, closes the committer’s own ticket but not somebody else’s', async () => {
    await grant(COMMITTER, ['tickets.create', 'tickets.manage_own'])

    const { updates } = await push(COMMITTER, 'fixes GHPERM-1, fixes GHPERM-2')

    expect(updates.map((u) => [u.ticketKey, u.success])).toEqual([
      ['GHPERM-1', false],
      ['GHPERM-2', true],
    ])
    expect(await columnOf(THEIRS)).toBe(TODO)
    expect(await columnOf(MINE)).toBe(DONE)
  })

  it('with tickets.manage_any, closes and starts any ticket', async () => {
    await grant(COMMITTER, ['tickets.manage_any'])

    const { updates } = await push(COMMITTER, 'fixes GHPERM-1, wip GHPERM-2')

    expect(updates.map((u) => u.success)).toEqual([true, true])
    expect(await columnOf(THEIRS)).toBe(DONE)
    expect(await columnOf(MINE)).toBe(IN_PROGRESS)
  })

  it('a system admin may close any ticket', async () => {
    const { updates } = await push(ADMIN, 'fixes GHPERM-1')

    expect(updates[0]).toMatchObject({ success: true })
    expect(await columnOf(THEIRS)).toBe(DONE)
  })

  it('a reference needs membership only', async () => {
    await grant(COMMITTER, [])

    const member = await push(COMMITTER, 'refs GHPERM-1')
    const outsider = await push(OUTSIDER, 'refs GHPERM-1')

    expect(member.updates[0]).toMatchObject({ action: 'reference', success: true })
    expect(outsider.updates[0]).toMatchObject({
      success: false,
      message: 'Not a member of project GHPERM',
    })
  })

  it('answers 401 without a valid API key', async () => {
    request.apiKey = `mcp_${'0'.repeat(64)}`

    const response = await POST(
      new Request('http://localhost/api/integrations/git-hook', {
        method: 'POST',
        body: JSON.stringify({ commits: [{ message: 'fixes GHPERM-1' }] }),
      }),
    )

    expect(response.status).toBe(401)
    expect(await columnOf(THEIRS)).toBe(TODO)
  })
})
