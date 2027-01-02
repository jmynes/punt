/**
 * A change of roles or members is decided by the ranks and permissions as
 * they are when it is written (real handlers and test database; only the
 * session is a stand-in).
 *
 * Each case: somebody's rank or permission is being taken away, and while that
 * change is under way they send a request that depended on it. The request
 * waits for the change and is then refused.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestDuringChange } from '@/__tests__/utils/interleave'
import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { ROLE_PRESETS } from '@/lib/permissions/presets'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { PATCH as patchMember, DELETE as removeMember } from '../../members/[memberId]/route'
import { POST as addMember } from '../../members/route'
import { DELETE as deleteRole, PATCH as patchRole } from '../[roleId]/route'
import { POST as reorderRoles } from '../reorder/route'
import { POST as resetDefaults } from '../reset-defaults/route'
import { POST as createRole } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'underlock-project', key: 'UNLCK' }
const ROLES = [
  { name: 'Owner', permissions: ROLE_PRESETS.Owner },
  { name: 'Admin', permissions: ROLE_PRESETS.Admin },
  { name: 'Lead', permissions: [...ROLE_PRESETS.Admin, PERMISSIONS.MEMBERS_ADMIN] },
  { name: 'Member', permissions: ROLE_PRESETS.Member },
  { name: 'Guest', permissions: [] },
  { name: 'Visitor', permissions: [] },
]
const ORDER = ROLES.map((role) => role.name)
const roleId = (name: string) => `underlock-role-${name}`

/** The lead acts; the second Owner is there so that the first can step down. */
const PEOPLE: Record<string, string | null> = {
  owner: 'Owner',
  secondOwner: 'Owner',
  lead: 'Lead',
  guest: 'Guest',
  outsider: null,
}
const userId = (person: string) => `underlock-${person}`
const memberId = (person: string) => `underlock-membership-${person}`

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: Object.keys(PEOPLE).map(userId) } } })
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  await db.user.createMany({
    data: Object.keys(PEOPLE).map((person) => ({
      id: userId(person),
      username: userId(person),
      name: person,
      passwordHash: 'x',
    })),
  })
})

beforeEach(async () => {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.project.create({ data: { id: PROJECT.id, name: 'Under lock', key: PROJECT.key } })
  await db.role.createMany({
    data: ROLES.map(({ name, permissions }, position) => ({
      id: roleId(name),
      name,
      position,
      permissions: [...permissions],
      isDefault: ['Owner', 'Admin', 'Member'].includes(name),
      projectId: PROJECT.id,
    })),
  })
  await db.projectMember.createMany({
    data: Object.entries(PEOPLE).flatMap(([person, role]) =>
      role
        ? [
            {
              id: memberId(person),
              userId: userId(person),
              projectId: PROJECT.id,
              roleId: roleId(role),
            },
          ]
        : [],
    ),
  })
})

afterAll(cleanup)

function request(method: string, body?: unknown) {
  return new Request('http://localhost/api', {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}
const params = <T extends object>(rest: T) => ({
  params: Promise.resolve({ projectId: PROJECT.key, ...rest }),
})

/** The requests of the lead. Each is allowed when nothing else happens. */
const REQUESTS: Record<string, () => Promise<Response>> = {
  'create a role': () =>
    createRole(request('POST', { name: 'Fresh', color: '#123456', permissions: [] }), params({})),
  'edit a role': () =>
    patchRole(
      request('PATCH', { permissions: [PERMISSIONS.TICKETS_CREATE] }),
      params({ roleId: roleId('Guest') }),
    ),
  'delete a role': () => deleteRole(request('DELETE'), params({ roleId: roleId('Visitor') })),
  'reorder the roles': () =>
    reorderRoles(
      request('POST', {
        roleIds: ['Owner', 'Admin', 'Lead', 'Guest', 'Member', 'Visitor'].map(roleId),
      }),
      params({}),
    ),
  'change overrides': () =>
    patchMember(
      request('PATCH', { overrides: [PERMISSIONS.TICKETS_CREATE] }),
      params({ memberId: memberId('guest') }),
    ),
  'change a role of a member': () =>
    patchMember(
      request('PATCH', { roleId: roleId('Member') }),
      params({ memberId: memberId('guest') }),
    ),
  'add a member': () =>
    addMember(
      request('POST', { userId: userId('outsider'), roleId: roleId('Member') }),
      params({}),
    ),
  'remove a member': () => removeMember(request('DELETE'), params({ memberId: memberId('guest') })),
}

/** Everything the requests could change. */
async function state() {
  return {
    roles: await db.role.findMany({
      where: { projectId: PROJECT.id },
      select: { name: true, position: true, permissions: true },
      orderBy: { name: 'asc' },
    }),
    members: await db.projectMember.findMany({
      where: { projectId: PROJECT.id },
      select: { userId: true, roleId: true, overrides: true },
      orderBy: { userId: 'asc' },
    }),
  }
}

const names = Object.keys(REQUESTS)

describe('what the lead may do', () => {
  it.each(names)('may %s', async (name) => {
    caller.sessionUserId = userId('lead')
    const before = await state()
    expect((await REQUESTS[name]()).status).toBeLessThan(300)
    expect(await state()).not.toEqual(before)
  })
})

const demoteLead = (tx: Prisma.TransactionClient) =>
  tx.projectMember.update({
    where: { id: memberId('lead') },
    data: { roleId: roleId('Visitor') },
  })

describe('a request that meets the demotion of its sender', () => {
  it.each(names)('is refused: %s', async (name) => {
    caller.sessionUserId = userId('lead')
    const before = await state()

    const response = await requestDuringChange(PROJECT.id, demoteLead, REQUESTS[name])

    expect(response.status).toBe(403)
    await db.projectMember.update({
      where: { id: memberId('lead') },
      data: { roleId: roleId('Lead') },
    })
    expect(await state()).toEqual(before)
  })
})

describe('a request that meets a reorder', () => {
  // The lead keeps every permission and loses only the rank: Guest, Member
  // and Visitor stand above Lead afterwards
  const sinkLead = async (tx: Prisma.TransactionClient) => {
    const order = [...ORDER.filter((name) => name !== 'Lead'), 'Lead']
    for (const [position, name] of order.entries()) {
      await tx.role.update({ where: { id: roleId(name) }, data: { position } })
    }
  }

  it.each(names.filter((name) => name !== 'create a role'))('is refused: %s', async (name) => {
    caller.sessionUserId = userId('lead')

    const response = await requestDuringChange(PROJECT.id, sinkLead, REQUESTS[name])

    expect(response.status).toBe(403)
  })
})

describe('"Reset to defaults" that meets the demotion of the Owner who sent it', () => {
  it('is refused', async () => {
    caller.sessionUserId = userId('owner')
    const before = (await state()).roles

    const response = await requestDuringChange(
      PROJECT.id,
      (tx) =>
        tx.projectMember.update({
          where: { id: memberId('owner') },
          data: { roleId: roleId('Admin') },
        }),
      () => resetDefaults(request('POST'), params({})),
    )

    expect(response.status).toBe(403)
    expect((await state()).roles).toEqual(before)
  })
})

describe('two role changes at once', () => {
  it('number new roles one after the other', async () => {
    caller.sessionUserId = userId('owner')
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        createRole(
          request('POST', { name: `New ${index}`, color: '#123456', permissions: [] }),
          params({}),
        ),
      ),
    )
    expect(responses.map((response) => response.status)).toEqual(Array(6).fill(201))
    const positions = (await state()).roles.map((role) => role.position).sort((a, b) => a - b)
    expect(positions).toEqual(Array.from({ length: ORDER.length + 6 }, (_, index) => index))
  })

  it('never leave a role deleted under a member who was just given it', async () => {
    caller.sessionUserId = userId('owner')
    for (let round = 0; round < 8; round++) {
      await Promise.all([
        patchMember(
          request('PATCH', { roleId: roleId('Visitor') }),
          params({ memberId: memberId('guest') }),
        ),
        deleteRole(request('DELETE'), params({ roleId: roleId('Visitor') })),
      ])
      expect(await db.projectMember.count({ where: { id: memberId('guest') } })).toBe(1)
      await db.projectMember.update({
        where: { id: memberId('guest') },
        data: { roleId: roleId('Guest') },
      })
      await db.role.upsert({
        where: { id: roleId('Visitor') },
        update: {},
        create: {
          id: roleId('Visitor'),
          name: 'Visitor',
          position: 5,
          permissions: [],
          projectId: PROJECT.id,
        },
      })
    }
  })
})
