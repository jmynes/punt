/**
 * Concurrent requests that both pass a route's "already exists?" check and then
 * insert or rename the same unique value (real test database; the session and
 * the rate limiter are mocked).
 *
 * The loser used to fail with Prisma P2002 and a 500. Each route must answer
 * the loser exactly as it answers a sequential duplicate.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ACTOR_ID = 'unique-race-actor'
const USER_A = 'unique-race-user-a'
const USER_B = 'unique-race-user-b'
const USER_IDS = [ACTOR_ID, USER_A, USER_B]
const PASSWORD = 'Unique-Race-Password-1'
const PROJECT_ID = 'unique-race-project'
const PROJECT_KEY = 'URACE'
const OTHER_PROJECT_IDS = ['unique-race-project-b', 'unique-race-project-c']
const CREATED_KEYS = ['URNEW', 'URKEY']
const CONCURRENCY = 4

// Each request runs as the user in this store (default: the system admin actor)
const { sessionUser } = vi.hoisted(() => ({
  sessionUser: { store: null as AsyncLocalStorage<string> | null },
}))
sessionUser.store = new AsyncLocalStorage<string>()

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({
    user: { id: sessionUser.store?.getStore() ?? 'unique-race-actor' },
  })),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: vi.fn(async () => ({
    allowed: true,
    remaining: 99,
    resetAt: new Date(),
    // The password confirmation gives its slot back when the password is right
    refund: async () => {},
  })),
  getClientIp: vi.fn(() => '127.0.0.1'),
}))

import { PATCH as ADMIN_USER_PATCH } from '../admin/users/[username]/route'
import { PATCH as ME_EMAIL_PATCH } from '../me/email/route'
import { PATCH as LABEL_PATCH } from '../projects/[projectId]/labels/[labelId]/route'
import { POST as LABEL_CREATE } from '../projects/[projectId]/labels/route'
import { POST as MEMBER_ADD } from '../projects/[projectId]/members/route'
import { PATCH as ROLE_PATCH } from '../projects/[projectId]/roles/[roleId]/route'
import { POST as ROLE_CREATE } from '../projects/[projectId]/roles/route'
import { PATCH as PROJECT_PATCH } from '../projects/[projectId]/route'
import { POST as LINK_CREATE } from '../projects/[projectId]/tickets/[ticketId]/links/route'
import { POST as PROJECT_CREATE } from '../projects/route'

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

function projectParams<T extends Record<string, string>>(extra?: T) {
  return {
    params: Promise.resolve({ projectId: PROJECT_KEY, ...extra } as { projectId: string } & T),
  }
}

/** Run the same request several times at once. */
function concurrently(run: (index: number) => Promise<Response>): Promise<Result[]> {
  return Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => run(i).then(read)))
}

function statuses(results: Result[]) {
  return results.map((r) => r.status).sort()
}

function losers(results: Result[], winningStatus: number) {
  return results.filter((r) => r.status !== winningStatus)
}

async function cleanup() {
  await db.project.deleteMany({
    where: {
      OR: [
        { id: { in: [PROJECT_ID, ...OTHER_PROJECT_IDS] } },
        { key: { in: [PROJECT_KEY, ...CREATED_KEYS] } },
      ],
    },
  })
  await db.user.deleteMany({ where: { id: { in: USER_IDS } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('unique-constraint races answer "already exists", not 500', () => {
  beforeAll(async () => {
    await cleanup()
    const passwordHash = hashSync(PASSWORD, 4)
    await db.user.createMany({
      data: [
        { id: ACTOR_ID, username: ACTOR_ID, name: 'Actor', passwordHash, isSystemAdmin: true },
        { id: USER_A, username: USER_A, name: 'User A', passwordHash },
        { id: USER_B, username: USER_B, name: 'User B', passwordHash },
      ],
    })
  })

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await db.project.deleteMany({
      where: {
        OR: [
          { id: { in: [PROJECT_ID, ...OTHER_PROJECT_IDS] } },
          { key: { in: [PROJECT_KEY, ...CREATED_KEYS] } },
        ],
      },
    })
    await db.user.updateMany({ where: { id: { in: USER_IDS } }, data: { email: null } })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Unique race',
        key: PROJECT_KEY,
        columns: { create: [{ id: 'unique-race-column', name: 'To Do', order: 0 }] },
        roles: {
          create: [
            { id: 'unique-race-role-member', name: 'Member', isDefault: true, position: 2 },
            { id: 'unique-race-role-x', name: 'Role X', position: 3 },
            { id: 'unique-race-role-y', name: 'Role Y', position: 4 },
          ],
        },
        labels: {
          create: [
            { id: 'unique-race-label-x', name: 'label-x', color: '#111111' },
            { id: 'unique-race-label-y', name: 'label-y', color: '#222222' },
          ],
        },
        tickets: {
          create: [
            {
              id: 'unique-race-ticket-1',
              number: 1,
              title: 'One',
              order: 0,
              columnId: 'unique-race-column',
            },
            {
              id: 'unique-race-ticket-2',
              number: 2,
              title: 'Two',
              order: 1,
              columnId: 'unique-race-column',
            },
          ],
        },
      },
    })
  })

  afterAll(cleanup)

  it('POST /api/projects: one project per key', async () => {
    const results = await concurrently(() =>
      PROJECT_CREATE(jsonRequest('POST', { name: 'New', key: 'URNEW', color: '#123456' })),
    )

    expect(statuses(results)).toEqual([201, 400, 400, 400])
    for (const loser of losers(results, 201)) {
      expect(loser.body).toEqual({ error: 'Project key already exists' })
    }
    expect(await db.project.count({ where: { key: 'URNEW' } })).toBe(1)
  })

  it('PATCH /api/projects/[projectId]: two projects renamed to the same key', async () => {
    await db.project.createMany({
      data: OTHER_PROJECT_IDS.map((id, i) => ({ id, name: `Other ${i}`, key: `URO${i}` })),
    })

    const results = await Promise.all(
      OTHER_PROJECT_IDS.map((id) =>
        PROJECT_PATCH(jsonRequest('PATCH', { key: 'URKEY' }), {
          params: Promise.resolve({ projectId: id }),
        }).then(read),
      ),
    )

    expect(statuses(results)).toEqual([200, 400])
    expect(losers(results, 200)[0].body).toEqual({ error: 'Project key already exists' })
    expect(await db.project.count({ where: { key: 'URKEY' } })).toBe(1)
  })

  it('POST .../labels: every caller gets the one label', async () => {
    const results = await concurrently(() =>
      LABEL_CREATE(jsonRequest('POST', { name: 'brand-new' }), projectParams()),
    )

    // The route returns the existing label for a duplicate name (200), so the
    // loser of the race gets that label too
    expect(statuses(results)).toEqual([200, 200, 200, 201])
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1)
    expect(await db.label.count({ where: { projectId: PROJECT_ID, name: 'brand-new' } })).toBe(1)
  })

  it('PATCH .../labels/[labelId]: two labels renamed to the same name', async () => {
    const results = await Promise.all(
      ['unique-race-label-x', 'unique-race-label-y'].map((labelId) =>
        LABEL_PATCH(jsonRequest('PATCH', { name: 'same-name' }), projectParams({ labelId })).then(
          read,
        ),
      ),
    )

    expect(statuses(results)).toEqual([200, 409])
    expect(losers(results, 200)[0].body).toEqual({ error: 'A label with this name already exists' })
  })

  it('POST .../roles: one role per name', async () => {
    const results = await concurrently(() =>
      ROLE_CREATE(jsonRequest('POST', { name: 'Reviewer', color: '#123456' }), projectParams()),
    )

    expect(statuses(results)).toEqual([201, 400, 400, 400])
    for (const loser of losers(results, 201)) {
      expect(loser.body).toEqual({ error: 'A role with this name already exists' })
    }
    expect(await db.role.count({ where: { projectId: PROJECT_ID, name: 'Reviewer' } })).toBe(1)
  })

  it('PATCH .../roles/[roleId]: two roles renamed to the same name', async () => {
    const results = await Promise.all(
      ['unique-race-role-x', 'unique-race-role-y'].map((roleId) =>
        ROLE_PATCH(jsonRequest('PATCH', { name: 'Same Role' }), projectParams({ roleId })).then(
          read,
        ),
      ),
    )

    expect(statuses(results)).toEqual([200, 400])
    expect(losers(results, 200)[0].body).toEqual({ error: 'A role with this name already exists' })
  })

  it('POST .../members: one membership per user', async () => {
    const results = await concurrently(() =>
      MEMBER_ADD(
        jsonRequest('POST', { userId: USER_A, roleId: 'unique-race-role-member' }),
        projectParams(),
      ),
    )

    const winner = results.find((r) => r.status < 300)
    expect(winner).toBeDefined()
    expect(statuses(results)).toEqual([winner?.status, 400, 400, 400])
    for (const loser of losers(results, winner?.status ?? 0)) {
      expect(loser.body).toEqual({ error: 'User is already a member of this project' })
    }
    expect(await db.projectMember.count({ where: { projectId: PROJECT_ID, userId: USER_A } })).toBe(
      1,
    )
  })

  it('POST .../tickets/[ticketId]/links: one link per pair and type', async () => {
    const results = await concurrently(() =>
      LINK_CREATE(
        jsonRequest('POST', { linkType: 'blocks', targetTicketId: 'unique-race-ticket-2' }),
        projectParams({ ticketId: 'unique-race-ticket-1' }),
      ),
    )

    expect(statuses(results)).toEqual([201, 400, 400, 400])
    for (const loser of losers(results, 201)) {
      expect(loser.body).toEqual({ error: 'This link already exists' })
    }
    expect(await db.ticketLink.count({ where: { fromTicketId: 'unique-race-ticket-1' } })).toBe(1)
  })

  it('PATCH /api/admin/users/[username]: two users given the same email', async () => {
    const results = await Promise.all(
      [USER_A, USER_B].map((username) =>
        ADMIN_USER_PATCH(jsonRequest('PATCH', { email: 'unique-race@example.com' }), {
          params: Promise.resolve({ username }),
        }).then(read),
      ),
    )

    expect(statuses(results)).toEqual([200, 400])
    expect(losers(results, 200)[0].body).toEqual({ error: 'Email already in use' })
    expect(await db.user.count({ where: { email: 'unique-race@example.com' } })).toBe(1)
  })

  it('PATCH /api/me/email: two users changing to the same email', async () => {
    const results = await Promise.all(
      [USER_A, USER_B].map((userId) =>
        sessionUser.store?.run(userId, () =>
          ME_EMAIL_PATCH(
            jsonRequest('PATCH', { email: 'unique-race-me@example.com', password: PASSWORD }),
          ).then(read),
        ),
      ),
    )

    expect(statuses(results as Result[])).toEqual([200, 400])
    expect(losers(results as Result[], 200)[0].body).toEqual({ error: 'Email already in use' })
    expect(await db.user.count({ where: { email: 'unique-race-me@example.com' } })).toBe(1)
  })
})
