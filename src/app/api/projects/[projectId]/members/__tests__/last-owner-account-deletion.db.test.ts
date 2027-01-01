/**
 * A project keeps an Owner when one Owner deletes their account at the moment
 * the other steps down or leaves (real handlers, real deletion, test database;
 * only the session is a stand-in).
 *
 * Each of the two is allowed on its own while the other Owner is there. Run
 * together, one of them must see what the other did and be refused.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { deleteUserAccount } from '@/lib/account-deletion'
import { db } from '@/lib/db'
import { ROLE_PRESETS } from '@/lib/permissions/presets'

const caller = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  return { scoped: new AsyncLocalStorage<string>() }
})

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => {
    const id = caller.scoped.getStore()
    return id ? { user: { id } } : null
  }),
}))

import { PATCH as patchMember, DELETE as removeMember } from '../[memberId]/route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'owner-race-project', key: 'ORACE' }
const LEAVING = 'owner-race-leaving'
const STAYING = 'owner-race-staying'
const STAYING_ROW = 'owner-race-membership-staying'
const OWNER_ROLE = 'owner-race-role-owner'
const MEMBER_ROLE = 'owner-race-role-member'
const ROUNDS = 8

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: [LEAVING, STAYING] } } })
  await db.deletedUser.deleteMany({ where: { id: { in: [LEAVING, STAYING] } } })
}

/** A project with two Owners and nobody else. */
async function twoOwners() {
  await cleanup()
  await db.user.createMany({
    data: [LEAVING, STAYING].map((id) => ({ id, username: id, name: id, passwordHash: 'x' })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Owner race', key: PROJECT.key } })
  await db.role.createMany({
    data: [
      { id: OWNER_ROLE, name: 'Owner', position: 0, permissions: ROLE_PRESETS.Owner },
      { id: MEMBER_ROLE, name: 'Member', position: 1, permissions: ROLE_PRESETS.Member },
    ].map((role) => ({ ...role, isDefault: true, projectId: PROJECT.id })),
  })
  await db.projectMember.createMany({
    data: [
      { userId: LEAVING, projectId: PROJECT.id, roleId: OWNER_ROLE },
      { id: STAYING_ROW, userId: STAYING, projectId: PROJECT.id, roleId: OWNER_ROLE },
    ],
  })
}

const params = { params: Promise.resolve({ projectId: PROJECT.key, memberId: STAYING_ROW }) }
const url = `http://localhost/api/projects/${PROJECT.key}/members/${STAYING_ROW}`

/** The other Owner makes themselves a Member. */
const stepDown = () =>
  caller.scoped.run(STAYING, async () => {
    const response = await patchMember(
      new Request(url, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roleId: MEMBER_ROLE }),
      }),
      params,
    )
    return response.status
  })

/** The other Owner leaves the project. */
const leave = () =>
  caller.scoped.run(STAYING, async () => {
    const response = await removeMember(new Request(url, { method: 'DELETE' }), params)
    return response.status
  })

const owners = () =>
  db.projectMember.count({ where: { projectId: PROJECT.id, role: { name: 'Owner' } } })

beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterAll(cleanup)

describe('an Owner deletes their account while the other Owner gives the role up', () => {
  it.each([
    ['steps down', stepDown],
    ['leaves', leave],
  ])('the other %s: exactly one of the two happens', async (_name, giveUp) => {
    for (let round = 0; round < ROUNDS; round++) {
      await twoOwners()

      const [deletion, status] = await Promise.all([deleteUserAccount(LEAVING, LEAVING), giveUp()])

      expect(await owners(), `round ${round}`).toBe(1)
      // The one that lost was refused for the right reason
      expect([deletion.deleted, status]).toEqual(deletion.deleted ? [true, 400] : [false, 200])
      if (!deletion.deleted) expect(deletion.reason).toBe('sole-owner')
    }
  })
})
