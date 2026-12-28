/**
 * Concurrent requests against the real handlers and the real test database
 * (the session and the rate limiter are mocked):
 *
 *   - a ticket link and its inverse created at the same time (one must win)
 *   - writes whose rows another request inserts first (watchers, sprint
 *     settings): no 500
 *   - a row deleted by another request between a handler's "does it exist?"
 *     check and its write (Prisma P2025): 404, not 500
 */

import { hashSync } from 'bcryptjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const ACTOR_ID = 'write-race-actor'
const USER_A = 'write-race-user-a'
const USER_B = 'write-race-user-b'
const USER_IDS = [ACTOR_ID, USER_A, USER_B]
const PASSWORD = 'Write-Race-Password-1'
const PROJECT_ID = 'write-race-project'
const PROJECT_KEY = 'WRACE'
const COLUMN = 'write-race-column'
const TICKET_1 = 'write-race-ticket-1'
const TICKET_2 = 'write-race-ticket-2'
const CONCURRENCY = 4

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => ({ user: { id: 'write-race-actor' } })),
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

import { DELETE as LABEL_DELETE } from '../projects/[projectId]/labels/[labelId]/route'
import { DELETE as MEMBER_DELETE } from '../projects/[projectId]/members/[memberId]/route'
import { DELETE as ROLE_DELETE } from '../projects/[projectId]/roles/[roleId]/route'
import { DELETE as PROJECT_DELETE, PATCH as PROJECT_PATCH } from '../projects/[projectId]/route'
import { DELETE as SPRINT_DELETE } from '../projects/[projectId]/sprints/[sprintId]/route'
import { PATCH as SPRINT_SETTINGS_PATCH } from '../projects/[projectId]/sprints/settings/route'
import { DELETE as LINK_DELETE } from '../projects/[projectId]/tickets/[ticketId]/links/[linkId]/route'
import { POST as LINK_CREATE } from '../projects/[projectId]/tickets/[ticketId]/links/route'
import { PATCH as TICKET_PATCH } from '../projects/[projectId]/tickets/[ticketId]/route'

type Result = { status: number; body: Record<string, unknown> }

function jsonRequest(method: string, body?: unknown) {
  return new Request('http://localhost/api/x', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })
}

async function read(response: Response): Promise<Result> {
  return { status: response.status, body: await response.json().catch(() => ({})) }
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

const statuses = (results: Result[]) => results.map((r) => r.status).sort()

async function removeProject() {
  await db.project.deleteMany({ where: { OR: [{ id: PROJECT_ID }, { key: PROJECT_KEY }] } })
}

async function cleanup() {
  await removeProject()
  await db.user.deleteMany({ where: { id: { in: USER_IDS } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 })

describe('concurrent writes', () => {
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
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await removeProject()
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Write race',
        key: PROJECT_KEY,
        columns: { create: [{ id: COLUMN, name: 'To Do', order: 0 }] },
        roles: {
          create: [
            { id: 'write-race-role-owner', name: 'Owner', isDefault: true, position: 0 },
            { id: 'write-race-role-member', name: 'Member', isDefault: true, position: 2 },
            { id: 'write-race-role-custom', name: 'Custom', position: 3 },
          ],
        },
        labels: { create: [{ id: 'write-race-label', name: 'label', color: '#111111' }] },
        sprints: { create: [{ id: 'write-race-sprint', name: 'Sprint 1', number: 1 }] },
        tickets: {
          create: [
            { id: TICKET_1, number: 1, title: 'One', order: 0, columnId: COLUMN },
            { id: TICKET_2, number: 2, title: 'Two', order: 1, columnId: COLUMN },
          ],
        },
        members: {
          create: [
            { id: 'write-race-member-actor', userId: ACTOR_ID, roleId: 'write-race-role-owner' },
            { id: 'write-race-member-a', userId: USER_A, roleId: 'write-race-role-member' },
            { id: 'write-race-member-b', userId: USER_B, roleId: 'write-race-role-member' },
          ],
        },
      },
    })
  })

  afterAll(cleanup)

  describe('a ticket link and its inverse', () => {
    // "A blocks B" and "B is blocked by A" are the same link. They are stored
    // as different rows, so the unique key does not stop the pair.
    it.each([
      ['blocks', 'is_blocked_by'],
      ['duplicates', 'is_duplicated_by'],
      ['relates_to', 'relates_to'],
    ] as const)('"%s" and "%s" created together: one link', async (linkType, inverse) => {
      const results = await Promise.all(
        [0, 1, 2, 3].map((index) =>
          (index % 2 === 0
            ? LINK_CREATE(
                jsonRequest('POST', { linkType, targetTicketId: TICKET_2 }),
                projectParams({ ticketId: TICKET_1 }),
              )
            : LINK_CREATE(
                jsonRequest('POST', { linkType: inverse, targetTicketId: TICKET_1 }),
                projectParams({ ticketId: TICKET_2 }),
              )
          ).then(read),
        ),
      )

      expect(statuses(results)).toEqual([201, 400, 400, 400])
      for (const loser of results.filter((r) => r.status === 400)) {
        expect(loser.body).toEqual({ error: 'This link already exists' })
      }
      expect(
        await db.ticketLink.count({
          where: { fromTicketId: { in: [TICKET_1, TICKET_2] } },
        }),
      ).toBe(1)
    })

    it('still allows a different kind of link between the same tickets', async () => {
      const create = (linkType: string) =>
        LINK_CREATE(
          jsonRequest('POST', { linkType, targetTicketId: TICKET_2 }),
          projectParams({ ticketId: TICKET_1 }),
        ).then(read)

      expect((await create('blocks')).status).toBe(201)
      expect((await create('relates_to')).status).toBe(201)
      expect((await create('blocks')).status).toBe(400)
    })
  })

  describe('rows another request inserts first', () => {
    it('PATCH ticket: the same watchers set by several requests at once', async () => {
      const results = await concurrently(() =>
        TICKET_PATCH(
          jsonRequest('PATCH', { watcherIds: [USER_A, USER_B] }),
          projectParams({ ticketId: TICKET_1 }),
        ),
      )

      expect(statuses(results)).toEqual([200, 200, 200, 200])
      expect(await db.ticketWatcher.count({ where: { ticketId: TICKET_1 } })).toBe(2)
    })

    it('PATCH ticket: a watcher listed twice in one request', async () => {
      const result = await TICKET_PATCH(
        jsonRequest('PATCH', { watcherIds: [USER_A, USER_A] }),
        projectParams({ ticketId: TICKET_1 }),
      ).then(read)

      expect(result.status).toBe(200)
      expect(await db.ticketWatcher.count({ where: { ticketId: TICKET_1 } })).toBe(1)
    })

    it('PATCH sprint settings: first save of a project without a settings row', async () => {
      expect(await db.projectSprintSettings.count({ where: { projectId: PROJECT_ID } })).toBe(0)

      const results = await concurrently((index) =>
        SPRINT_SETTINGS_PATCH(
          jsonRequest('PATCH', { defaultSprintDuration: 7 + index }),
          projectParams(),
        ),
      )

      expect(statuses(results)).toEqual([200, 200, 200, 200])
      expect(await db.projectSprintSettings.count({ where: { projectId: PROJECT_ID } })).toBe(1)
    })
  })

  describe('a row deleted by another request before the write (P2025)', () => {
    /** Every request finds the row; only one can delete it. */
    async function expectOneDeletion(results: Result[]) {
      const sorted = statuses(results)
      expect(sorted.filter((status) => status >= 500)).toEqual([])
      expect(sorted.filter((status) => status === 200)).toHaveLength(1)
      expect(sorted.filter((status) => status === 404)).toHaveLength(CONCURRENCY - 1)
    }

    it('DELETE label', async () => {
      const results = await concurrently(() =>
        LABEL_DELETE(jsonRequest('DELETE'), projectParams({ labelId: 'write-race-label' })),
      )
      await expectOneDeletion(results)
    })

    it('DELETE member', async () => {
      const results = await concurrently(() =>
        MEMBER_DELETE(jsonRequest('DELETE'), projectParams({ memberId: 'write-race-member-a' })),
      )
      await expectOneDeletion(results)
    })

    it('DELETE role', async () => {
      const results = await concurrently(() =>
        ROLE_DELETE(jsonRequest('DELETE'), projectParams({ roleId: 'write-race-role-custom' })),
      )
      await expectOneDeletion(results)
    })

    it('DELETE sprint', async () => {
      const results = await concurrently(() =>
        SPRINT_DELETE(jsonRequest('DELETE'), projectParams({ sprintId: 'write-race-sprint' })),
      )
      await expectOneDeletion(results)
    })

    it('DELETE ticket link', async () => {
      await db.ticketLink.create({
        data: {
          id: 'write-race-link',
          fromTicketId: TICKET_1,
          toTicketId: TICKET_2,
          linkType: 'blocks',
        },
      })
      const results = await concurrently(() =>
        LINK_DELETE(
          jsonRequest('DELETE'),
          projectParams({ ticketId: TICKET_1, linkId: 'write-race-link' }),
        ),
      )
      await expectOneDeletion(results)
    })

    it('DELETE project', async () => {
      const results = await concurrently(() =>
        PROJECT_DELETE(jsonRequest('DELETE', { confirmPassword: PASSWORD }), projectParams()),
      )
      await expectOneDeletion(results)
    })

    it('PATCH project while it is being deleted', async () => {
      const [patches, removal] = await Promise.all([
        Promise.all(
          [0, 1, 2].map((index) =>
            PROJECT_PATCH(jsonRequest('PATCH', { name: `Renamed ${index}` }), projectParams()).then(
              read,
            ),
          ),
        ),
        PROJECT_DELETE(jsonRequest('DELETE', { confirmPassword: PASSWORD }), projectParams()).then(
          read,
        ),
      ])

      expect(removal.status).toBe(200)
      for (const patch of patches) expect([200, 404]).toContain(patch.status)
    })
  })
})
