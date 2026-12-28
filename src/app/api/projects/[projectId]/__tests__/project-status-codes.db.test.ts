/**
 * Status codes of the project routes for the four kinds of caller, through the
 * real auth helpers and the real test database (only the session is mocked):
 *
 *   no session            -> 401
 *   unknown project       -> 404 (was 500: "Project not found" was a plain Error)
 *   not a project member  -> 403
 *   member                -> 200
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'

const MEMBER_ID = 'status-codes-member'
const OUTSIDER_ID = 'status-codes-outsider'
const PROJECT_ID = 'status-codes-project'
const PROJECT_KEY = 'STATC'
const ROLE_ID = 'status-codes-role'

// The session is the only thing mocked: who is signed in, if anyone.
const session = vi.hoisted(() => ({ userId: null as string | null }))

vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (session.userId ? { user: { id: session.userId } } : null)),
}))
vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers()),
}))

import { GET as COLUMNS } from '../columns/route'
import { GET as EVENTS } from '../events/route'
import { DELETE as LABEL_DELETE, PATCH as LABEL_PATCH } from '../labels/[labelId]/route'
import { POST as LABEL_CREATE, GET as LABELS } from '../labels/route'
import { GET as MEMBERS } from '../members/route'
import { GET as MY_PERMISSIONS } from '../my-permissions/route'
import { GET as REPOSITORY } from '../repository/route'
import { GET as ROLES } from '../roles/route'
import { GET as PROJECT } from '../route'
import { GET as SPRINTS_ACTIVE } from '../sprints/active/route'
import { GET as SPRINTS } from '../sprints/route'
import { GET as SPRINT_SETTINGS } from '../sprints/settings/route'
import { GET as TICKETS } from '../tickets/route'

// Every handler takes a subset of these params
type Params = { projectId: string; labelId: string }
type Handler = (request: Request, context: { params: Promise<Params> }) => Promise<Response>

/** GET routes any member may read. `events` is a stream, so its 200 is not read here. */
const READ_ROUTES: Array<[string, Handler]> = [
  ['GET /api/projects/[projectId]', PROJECT],
  ['GET .../my-permissions', MY_PERMISSIONS],
  ['GET .../members', MEMBERS],
  ['GET .../roles', ROLES],
  ['GET .../sprints', SPRINTS],
  ['GET .../sprints/active', SPRINTS_ACTIVE],
  ['GET .../sprints/settings', SPRINT_SETTINGS],
  ['GET .../tickets', TICKETS],
  ['GET .../labels', LABELS],
  ['GET .../columns', COLUMNS],
  ['GET .../repository', REPOSITORY],
]

const ALL_ROUTES: Array<[string, Handler]> = [...READ_ROUTES, ['GET .../events', EVENTS]]

function call(handler: Handler, projectId: string) {
  return handler(new Request(`http://localhost/api/projects/${projectId}/x`), {
    params: Promise.resolve({ projectId, labelId: 'no-such-label' }),
  })
}

function callWithBody(handler: Handler, method: string, projectId: string, body: unknown) {
  return handler(
    new Request(`http://localhost/api/projects/${projectId}/x`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId, labelId: 'no-such-label' }) },
  )
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: { in: [MEMBER_ID, OUTSIDER_ID] } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

describe('project routes: 401 / 404 / 403 / 200', () => {
  beforeAll(async () => {
    await cleanup()
    await db.user.createMany({
      data: [
        { id: MEMBER_ID, username: MEMBER_ID, name: 'Member', passwordHash: 'x' },
        { id: OUTSIDER_ID, username: OUTSIDER_ID, name: 'Outsider', passwordHash: 'x' },
      ],
    })
    await db.project.create({
      data: {
        id: PROJECT_ID,
        name: 'Status codes',
        key: PROJECT_KEY,
        columns: { create: [{ name: 'To Do', order: 0 }] },
      },
    })
    await db.role.create({
      data: { id: ROLE_ID, name: 'Member', projectId: PROJECT_ID, permissions: [], position: 0 },
    })
    await db.projectMember.create({
      data: { userId: MEMBER_ID, projectId: PROJECT_ID, roleId: ROLE_ID },
    })
  })

  afterAll(cleanup)

  describe('unknown project', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each(ALL_ROUTES)('%s answers 404, not 500', async (_name, handler) => {
      session.userId = MEMBER_ID
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

      const response = await call(handler, 'no-such-project')

      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Project not found' })
      // A missing project is an expected outcome, not a server fault to log
      expect(consoleError).not.toHaveBeenCalled()
    })

    it('answers 404 for the optimistic id the client used to send', async () => {
      session.userId = MEMBER_ID
      const response = await call(MY_PERMISSIONS, 'temp-1766900000000')
      expect(response.status).toBe(404)
    })

    it.each([
      [
        'POST .../labels',
        () => callWithBody(LABEL_CREATE, 'POST', 'no-such-project', { name: 'x' }),
      ],
      [
        'PATCH .../labels/[labelId]',
        () => callWithBody(LABEL_PATCH, 'PATCH', 'no-such-project', { name: 'x' }),
      ],
      [
        'DELETE .../labels/[labelId]',
        () => callWithBody(LABEL_DELETE, 'DELETE', 'no-such-project', {}),
      ],
    ])('%s answers 404, not 500', async (_name, run) => {
      session.userId = MEMBER_ID
      const response = await run()
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ error: 'Project not found' })
    })
  })

  describe('no session', () => {
    it.each(ALL_ROUTES)('%s answers 401 for a real project', async (_name, handler) => {
      session.userId = null
      const response = await call(handler, PROJECT_KEY)
      expect(response.status).toBe(401)
      expect(await response.json()).toEqual({ error: 'Unauthorized' })
    })

    it.each(ALL_ROUTES)('%s answers 401 for an unknown project too', async (_name, handler) => {
      // Authentication is checked first, so the answer does not reveal which keys exist
      session.userId = null
      const response = await call(handler, 'no-such-project')
      expect(response.status).toBe(401)
    })
  })

  describe('signed in but not a member', () => {
    it.each(ALL_ROUTES)('%s answers 403 for a real project', async (_name, handler) => {
      session.userId = OUTSIDER_ID
      const response = await call(handler, PROJECT_KEY)
      expect(response.status).toBe(403)
    })
  })

  describe('member', () => {
    it.each(READ_ROUTES)('%s answers 200 (by key and by id)', async (_name, handler) => {
      session.userId = MEMBER_ID
      expect((await call(handler, PROJECT_KEY)).status).toBe(200)
      expect((await call(handler, PROJECT_ID)).status).toBe(200)
    })
  })
})
