/**
 * Integration tests: an account that is the only owner of a project cannot be
 * deleted, and a deleted account's avatar file goes with it (PUNT-465).
 *
 * Real test database and real handlers (DELETE /api/me/account and
 * DELETE /api/admin/users/[username]?permanent=true); the session is mocked
 * and the password check always passes.
 */

import type { AsyncLocalStorage } from 'node:async_hooks'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { InMemoryStorage } from '@/lib/file-storage'
import { getFileStorage, setFileStorage } from '@/lib/upload-storage'

const PREFIX = 'own465'
const OWNER = `${PREFIX}-owner`
const CO_OWNER = `${PREFIX}-co-owner`
const MEMBER = `${PREFIX}-member`
const ADMIN = `${PREFIX}-admin`
const SHARED = `${PREFIX}-shared`
const SOLO = `${PREFIX}-solo`

const session = vi.hoisted(() => ({ store: null as AsyncLocalStorage<string> | null }))

vi.mock('@/lib/auth-helpers', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const store = new AsyncLocalStorage<string>()
  session.store = store
  const current = async () => ({
    id: store.getStore() ?? '',
    username: store.getStore() ?? '',
    isSystemAdmin: true,
    isActive: true,
  })
  return {
    requireAuth: vi.fn(current),
    requireSystemAdmin: vi.fn(current),
    getSessionBinding: vi.fn(async () => null),
  }
})
vi.mock('@/lib/password', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/password')>()),
  verifyPassword: vi.fn().mockResolvedValue(true),
}))

import { DELETE as ADMIN_DELETE_USER } from '@/app/api/admin/users/[username]/route'
import { DELETE as DELETE_ACCOUNT } from '@/app/api/me/account/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

type Result = { status: number; body: Record<string, unknown> }

/** Run `task` as the signed-in user `userId` (each concurrent request keeps its own). */
function as<T>(userId: string, task: () => Promise<T>): Promise<T> {
  if (!session.store) throw new Error('the auth helpers were not mocked')
  return session.store.run(userId, task)
}

async function deleteOwnAccount(userId: string): Promise<Result> {
  const response = await as(userId, () =>
    DELETE_ACCOUNT(
      new Request('http://localhost/api/me/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'whatever', confirmation: 'DELETE MY ACCOUNT' }),
      }),
    ),
  )
  return { status: response.status, body: await response.json() }
}

async function deleteAsAdmin(username: string): Promise<Result> {
  const response = await as(ADMIN, () =>
    ADMIN_DELETE_USER(
      new Request(`http://localhost/api/admin/users/${username}?permanent=true`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmPassword: 'whatever' }),
      }),
      { params: Promise.resolve({ username }) },
    ),
  )
  return { status: response.status, body: await response.json() }
}

const exists = async (userId: string) => (await db.user.count({ where: { id: userId } })) === 1

async function owners(projectId: string): Promise<string[]> {
  const rows = await db.projectMember.findMany({
    where: { projectId, role: { name: 'Owner' } },
    select: { userId: true },
    orderBy: { userId: 'asc' },
  })
  return rows.map((row) => row.userId)
}

async function createProject(id: string, key: string, members: Record<string, 'Owner' | 'Member'>) {
  await db.project.create({
    data: {
      id,
      name: `Project ${key}`,
      key,
      roles: {
        create: [
          { id: `${id}-owner-role`, name: 'Owner', isDefault: true, position: 0 },
          { id: `${id}-member-role`, name: 'Member', isDefault: true, position: 1 },
        ],
      },
    },
  })
  await db.projectMember.createMany({
    data: Object.entries(members).map(([userId, role]) => ({
      userId,
      projectId: id,
      roleId: `${id}-${role.toLowerCase()}-role`,
    })),
  })
}

async function removeTestData() {
  await db.rateLimit.deleteMany({ where: { identifier: { startsWith: PREFIX } } })
  await db.project.deleteMany({ where: { id: { startsWith: PREFIX } } })
  await db.user.deleteMany({ where: { id: { startsWith: PREFIX } } })
  // And the records of the accounts a test deleted: the ids are used again
  await db.deletedUser.deleteMany({ where: { id: { startsWith: PREFIX } } })
}

/** Resolves once `count` database sessions are waiting for a lock. */
async function waitForBlockedSessions(count: number) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (waiting >= count) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Timed out waiting for ${count} requests to reach the held row`)
}

const HELD = { timeout: 30_000, maxWait: 30_000 }

const realStorage = getFileStorage()
let storage: InMemoryStorage

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await removeTestData()
  storage = new InMemoryStorage()
  setFileStorage(storage)
  await db.user.createMany({
    data: [OWNER, CO_OWNER, MEMBER].map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
    })),
  })
  // Two administrators, so that deleting one is never refused as "the last"
  await db.user.createMany({
    data: [ADMIN, `${PREFIX}-admin-2`].map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: true,
    })),
  })
})

afterEach(() => {
  setFileStorage(realStorage)
})

afterAll(removeTestData)

describe('deleting the only owner of a project', () => {
  describe.each([
    { path: 'DELETE /api/me/account', run: () => deleteOwnAccount(OWNER) },
    { path: 'DELETE /api/admin/users/[username]?permanent=true', run: () => deleteAsAdmin(OWNER) },
  ])('$path', ({ run }) => {
    it('is refused with 400, naming the project, when the project has other members', async () => {
      await createProject(SHARED, 'OWNSHARED', { [OWNER]: 'Owner', [MEMBER]: 'Member' })

      const { status, body } = await run()

      expect(status).toBe(400)
      expect(body.error).toContain('OWNSHARED')
      expect(body.error).toMatch(/only owner/i)
      expect(body.projectKeys).toEqual(['OWNSHARED'])
      expect(await exists(OWNER)).toBe(true)
      expect(await owners(SHARED)).toEqual([OWNER])
    })

    it('is refused as well when they are the only member of the project', async () => {
      await createProject(SOLO, 'OWNSOLO', { [OWNER]: 'Owner' })

      const { status, body } = await run()

      expect(status).toBe(400)
      expect(body.error).toContain('OWNSOLO')
      expect(body.projectKeys).toEqual(['OWNSOLO'])
      expect(await exists(OWNER)).toBe(true)
      expect(await db.project.count({ where: { id: SOLO } })).toBe(1)
    })

    it('names every such project, in order of key', async () => {
      await createProject(SHARED, 'OWNSHARED', { [OWNER]: 'Owner', [MEMBER]: 'Member' })
      await createProject(SOLO, 'OWNSOLO', { [OWNER]: 'Owner' })
      // One they co-own is not in the way
      await createProject(`${PREFIX}-co`, 'OWNCO', { [OWNER]: 'Owner', [CO_OWNER]: 'Owner' })

      const { status, body } = await run()

      expect(status).toBe(400)
      expect(body.projectKeys).toEqual(['OWNSHARED', 'OWNSOLO'])
      expect(body.error).toContain('OWNSHARED, OWNSOLO')
      expect(body.error).not.toContain('OWNCO')
    })

    it('goes through when the project has another owner', async () => {
      await createProject(SHARED, 'OWNSHARED', {
        [OWNER]: 'Owner',
        [CO_OWNER]: 'Owner',
        [MEMBER]: 'Member',
      })

      const { status } = await run()

      expect(status).toBe(200)
      expect(await exists(OWNER)).toBe(false)
      expect(await owners(SHARED)).toEqual([CO_OWNER])
    })

    it('goes through for a member who owns nothing', async () => {
      await createProject(SHARED, 'OWNSHARED', { [CO_OWNER]: 'Owner', [OWNER]: 'Member' })

      const { status } = await run()

      expect(status).toBe(200)
      expect(await exists(OWNER)).toBe(false)
    })

    it('goes through once ownership has been handed over', async () => {
      await createProject(SHARED, 'OWNSHARED', { [OWNER]: 'Owner', [MEMBER]: 'Member' })
      expect((await run()).status).toBe(400)

      await db.projectMember.update({
        where: { userId_projectId: { userId: MEMBER, projectId: SHARED } },
        data: { roleId: `${SHARED}-owner-role` },
      })

      expect((await run()).status).toBe(200)
      expect(await owners(SHARED)).toEqual([MEMBER])
    })
  })

  it('never lets the two owners of a project both leave at the same moment', async () => {
    for (let round = 0; round < 5; round++) {
      await db.project.deleteMany({ where: { id: SHARED } })
      await db.user.deleteMany({ where: { id: { in: [OWNER, CO_OWNER] } } })
      // And the records of the accounts a test deleted: the ids are used again
      await db.deletedUser.deleteMany({ where: { id: { in: [OWNER, CO_OWNER] } } })
      await db.user.createMany({
        data: [OWNER, CO_OWNER].map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
      })
      await createProject(SHARED, 'OWNSHARED', {
        [OWNER]: 'Owner',
        [CO_OWNER]: 'Owner',
        [MEMBER]: 'Member',
      })

      // Real concurrent requests: each sees the other as "the owner who stays"
      const results = await Promise.all([deleteOwnAccount(OWNER), deleteOwnAccount(CO_OWNER)])

      expect(results.map((result) => result.status).sort(), `round ${round}`).toEqual([200, 400])
      const left = await owners(SHARED)
      expect(left, `round ${round}`).toHaveLength(1)
      expect(await exists(left[0])).toBe(true)
    }
  })

  it('waits for a role change that is under way, and counts the owners it leaves', async () => {
    await createProject(SHARED, 'OWNSHARED', {
      [OWNER]: 'Owner',
      [CO_OWNER]: 'Owner',
      [MEMBER]: 'Member',
    })

    // The other owner is being demoted in a transaction that has not committed
    // yet. The deletion must not decide on the owners as they were before it.
    const held = await db.$transaction(async (tx) => {
      await tx.projectMember.update({
        where: { userId_projectId: { userId: CO_OWNER, projectId: SHARED } },
        data: { roleId: `${SHARED}-member-role` },
      })
      const pending = deleteOwnAccount(OWNER)
      await waitForBlockedSessions(1)
      return { pending }
    }, HELD)

    const { status, body } = await held.pending
    expect(status).toBe(400)
    expect(body.projectKeys).toEqual(['OWNSHARED'])
    expect(await owners(SHARED)).toEqual([OWNER])
  })

  it('holds the other owners in place until the deletion has committed', async () => {
    await createProject(SHARED, 'OWNSHARED', {
      [OWNER]: 'Owner',
      [CO_OWNER]: 'Owner',
    })

    // Hold the leaving user's row: the deletion has checked the owners and is
    // waiting to delete. A demotion of the other owner that starts now has to
    // wait for the deletion instead of slipping in between check and delete.
    const held = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${OWNER} FOR UPDATE`
      const deletion = deleteOwnAccount(OWNER)
      await waitForBlockedSessions(1)
      let demoted = false
      const demotion = db.projectMember
        .update({
          where: { userId_projectId: { userId: CO_OWNER, projectId: SHARED } },
          data: { roleId: `${SHARED}-member-role` },
        })
        .then(() => {
          demoted = true
        })
      await waitForBlockedSessions(2)
      expect(demoted).toBe(false)
      return { deletion, demotion }
    }, HELD)

    expect((await held.deletion).status).toBe(200)
    await held.demotion
  })
})

describe('the avatar file of a deleted account', () => {
  const AVATAR_URL = `/uploads/avatars/avatar-${OWNER}-1.webp`
  const avatarPath = () => `${process.cwd()}/public${AVATAR_URL}`

  beforeEach(async () => {
    await storage.writeFile(avatarPath(), Buffer.from('avatar'))
    await db.user.update({ where: { id: OWNER }, data: { avatar: AVATAR_URL } })
  })

  it.each([
    { path: 'DELETE /api/me/account', run: () => deleteOwnAccount(OWNER) },
    { path: 'DELETE /api/admin/users/[username]?permanent=true', run: () => deleteAsAdmin(OWNER) },
  ])('is removed by $path', async ({ run }) => {
    expect((await run()).status).toBe(200)

    expect(storage.hasFile(avatarPath())).toBe(false)
  })

  it('stays when the deletion is refused', async () => {
    await createProject(SOLO, 'OWNSOLO', { [OWNER]: 'Owner' })

    expect((await deleteOwnAccount(OWNER)).status).toBe(400)

    expect(storage.hasFile(avatarPath())).toBe(true)
  })

  it('does not fail the deletion when the file is already gone', async () => {
    storage.clear()

    expect((await deleteOwnAccount(OWNER)).status).toBe(200)
    expect(await exists(OWNER)).toBe(false)
  })

  it('never removes a file outside the avatars directory', async () => {
    const elsewhere = `${process.cwd()}/public/uploads/other.webp`
    await storage.writeFile(elsewhere, Buffer.from('not an avatar'))
    await db.user.update({
      where: { id: OWNER },
      data: { avatar: '/uploads/avatars/../other.webp' },
    })

    expect((await deleteOwnAccount(OWNER)).status).toBe(200)

    expect(storage.hasFile(elsewhere)).toBe(true)
  })
})
