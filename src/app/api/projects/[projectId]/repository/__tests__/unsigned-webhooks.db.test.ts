/**
 * The "Accept unsigned webhooks" setting of a project (real handlers and
 * test database; only the session is mocked).
 *
 * It is part of the repository settings: readable by members, changeable by
 * whoever may change those (project.settings), off unless switched on.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { PERMISSIONS, type Permission } from '@/lib/permissions'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { GET, PATCH } from '../route'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const PROJECT = { id: 'unsgn-project', key: 'UNSGN' }
const SETTINGS_MANAGER = 'unsgn-manager'
const MEMBER = 'unsgn-member'
const OUTSIDER = 'unsgn-outsider'
const ADMIN = 'unsgn-admin'
const USERS = [SETTINGS_MANAGER, MEMBER, OUTSIDER, ADMIN]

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

beforeEach(async () => {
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
    data: {
      id: PROJECT.id,
      name: 'Unsigned',
      key: PROJECT.key,
      repositoryUrl: 'https://github.com/unsgn/repo',
    },
  })
  await grant(SETTINGS_MANAGER, [PERMISSIONS.PROJECT_SETTINGS])
  // Everything except the permission that guards the repository settings
  await grant(
    MEMBER,
    Object.values(PERMISSIONS).filter((p) => p !== PERMISSIONS.PROJECT_SETTINGS),
  )
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterAll(cleanup)

const context = { params: Promise.resolve({ projectId: PROJECT.key }) }

async function read(userId: string | null) {
  caller.sessionUserId = userId
  const response = await GET(new Request('http://localhost/api/projects/UNSGN/repository'), context)
  return { status: response.status, body: await response.json() }
}

async function patch(userId: string | null, body: unknown) {
  caller.sessionUserId = userId
  const response = await PATCH(
    new Request('http://localhost/api/projects/UNSGN/repository', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    context,
  )
  return { status: response.status, body: await response.json() }
}

const stored = async () =>
  (await db.project.findUniqueOrThrow({ where: { id: PROJECT.id } })).acceptUnsignedWebhooks

describe('acceptUnsignedWebhooks in the repository settings', () => {
  it('is off for a project that never set it, and members can read it', async () => {
    const { status, body } = await read(MEMBER)

    expect(status).toBe(200)
    expect(body.acceptUnsignedWebhooks).toBe(false)
  })

  it('can be switched on and off by someone who may change the repository settings', async () => {
    const on = await patch(SETTINGS_MANAGER, { acceptUnsignedWebhooks: true })
    expect(on.status).toBe(200)
    expect(on.body.acceptUnsignedWebhooks).toBe(true)
    expect(await stored()).toBe(true)
    expect((await read(MEMBER)).body.acceptUnsignedWebhooks).toBe(true)

    const off = await patch(SETTINGS_MANAGER, { acceptUnsignedWebhooks: false })
    expect(off.body.acceptUnsignedWebhooks).toBe(false)
    expect(await stored()).toBe(false)
  })

  it('can be switched on by a system admin', async () => {
    expect((await patch(ADMIN, { acceptUnsignedWebhooks: true })).status).toBe(200)
    expect(await stored()).toBe(true)
  })

  it.each([
    ['a member without the project settings permission', MEMBER, 403],
    ['a user outside the project', OUTSIDER, 403],
    ['nobody (no session)', null, 401],
  ])('cannot be switched on by %s', async (_name, userId, expected) => {
    const { status } = await patch(userId, { acceptUnsignedWebhooks: true })

    expect(status).toBe(expected)
    expect(await stored()).toBe(false)
  })

  it('is not changed by a request that does not mention it', async () => {
    await patch(SETTINGS_MANAGER, { acceptUnsignedWebhooks: true })

    const { status, body } = await patch(SETTINGS_MANAGER, { defaultBranch: 'main' })

    expect(status).toBe(200)
    expect(body.acceptUnsignedWebhooks).toBe(true)
    expect(await stored()).toBe(true)
  })

  it.each([
    ['"true"', 'true'],
    ['1', 1],
    ['null', null],
  ])('refuses %s: only true or false', async (_name, value) => {
    const { status } = await patch(SETTINGS_MANAGER, { acceptUnsignedWebhooks: value })

    expect(status).toBe(400)
    expect(await stored()).toBe(false)
  })

  it('is not switched on by generating or removing a secret', async () => {
    await patch(SETTINGS_MANAGER, { generateWebhookSecret: true })
    expect(await stored()).toBe(false)
    await patch(SETTINGS_MANAGER, { clearWebhookSecret: true })
    expect(await stored()).toBe(false)
  })
})

describe('a generated webhook secret', () => {
  it("has PUNT's own prefix, so that no scanner takes it for another provider's", async () => {
    const { status, body } = await patch(SETTINGS_MANAGER, { generateWebhookSecret: true })

    expect(status).toBe(200)
    expect(body.webhookSecret).toMatch(/^puntwh_[0-9a-f]{32}$/)
    const project = await db.project.findUniqueOrThrow({ where: { id: PROJECT.id } })
    expect(project.webhookSecret).toBe(body.webhookSecret)
  })
})
