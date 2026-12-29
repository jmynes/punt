/**
 * Which roles someone who manages a project's members may hand out (real
 * handlers and test database; only the session is a stand-in).
 *
 * One rule, for adding a member (POST, by user id or by exact identifier) and
 * for changing a member's role (PATCH): a role can be assigned only by someone
 * whose own role ranks strictly above it. A system admin may assign any role.
 * Nobody below the top can hand out their own rank or a higher one, so nobody
 * can use `members.manage` to give an account more access than they have
 * themselves.
 *
 * The top role is the exception: an Owner may make another member an Owner,
 * and may demote or remove another Owner. A project always keeps one Owner.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { ROLE_PRESETS } from '@/lib/permissions/presets'

const caller = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks')
  return {
    sessionUserId: null as string | null,
    /** The session of one request, for requests that run at the same time */
    scoped: new AsyncLocalStorage<string>(),
  }
})

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => {
    const id = caller.scoped.getStore() ?? caller.sessionUserId
    return id ? { user: { id } } : null
  }),
}))
vi.mock('@/lib/registration', () => ({ isRegistrationOpen: vi.fn(async () => true) }))

import { PATCH as patchMember, DELETE as removeMember } from '../[memberId]/route'
import { POST as addMember } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'rank-project', key: 'RANK' }

/** The default roles, and a custom one between Admin and Member. */
const ROLES = [
  { id: 'rank-role-owner', name: 'Owner', position: 0, permissions: ROLE_PRESETS.Owner },
  { id: 'rank-role-admin', name: 'Admin', position: 1, permissions: ROLE_PRESETS.Admin },
  {
    id: 'rank-role-lead',
    name: 'Lead',
    position: 2,
    permissions: [PERMISSIONS.MEMBERS_MANAGE, PERMISSIONS.TICKETS_CREATE],
  },
  { id: 'rank-role-member', name: 'Member', position: 3, permissions: ROLE_PRESETS.Member },
] as const
type RoleName = (typeof ROLES)[number]['name']
const roleId = (name: RoleName) => ROLES.find((role) => role.name === name)?.id as string

/** Who acts: a member in each role, and people the rank rule treats specially. */
const ACTORS = {
  owner: { id: 'rank-owner', role: 'Owner' },
  admin: { id: 'rank-admin', role: 'Admin' },
  lead: { id: 'rank-lead', role: 'Lead' },
  /** The Member role does not manage members */
  member: { id: 'rank-member', role: 'Member' },
  /** A Member who was given `members.manage` as a personal override */
  memberWithManage: { id: 'rank-member-manage', role: 'Member' },
  /** Not a member of the project at all */
  systemAdmin: { id: 'rank-sysadmin', role: null },
} as const
type ActorName = keyof typeof ACTORS

/** Accounts outside the project, to be added. */
const CANDIDATE = 'rank-candidate'
/** A member in the lowest role whose role is changed. */
const SUBJECT = 'rank-subject'
const SUBJECT_ROW = 'rank-membership-subject'

const USERS = [...Object.values(ACTORS).map((actor) => actor.id), CANDIDATE, SUBJECT]

/**
 * actor -> the roles that actor may assign. Everything else is refused.
 * (An Owner can make another Owner; no other role hands out its own rank.)
 */
const MAY_ASSIGN: Record<ActorName, RoleName[]> = {
  owner: ['Owner', 'Admin', 'Lead', 'Member'],
  admin: ['Lead', 'Member'],
  lead: ['Member'],
  member: [],
  memberWithManage: [],
  systemAdmin: ['Owner', 'Admin', 'Lead', 'Member'],
}

const PAIRS = (Object.keys(ACTORS) as ActorName[]).flatMap((actor) =>
  ROLES.map((role) => ({ actor, role: role.name, allowed: MAY_ASSIGN[actor].includes(role.name) })),
)

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: USERS } } })
  await db.rateLimit.deleteMany({ where: { endpoint: 'projects/members/add' } })
}

beforeAll(async () => {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((id) => ({
      id,
      username: id,
      name: `Person ${id}`,
      email: `${id}@rank.example`,
      passwordHash: 'x',
      isSystemAdmin: id === ACTORS.systemAdmin.id,
    })),
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Rank', key: PROJECT.key } })
  await db.role.createMany({
    data: ROLES.map((role) => ({
      id: role.id,
      name: role.name,
      position: role.position,
      permissions: [...role.permissions],
      isDefault: role.name !== 'Lead',
      projectId: PROJECT.id,
    })),
  })
  await db.projectMember.createMany({
    data: [
      ...Object.values(ACTORS)
        .filter((actor) => actor.role !== null)
        .map((actor) => ({
          userId: actor.id,
          projectId: PROJECT.id,
          roleId: roleId(actor.role as RoleName),
          ...(actor.id === ACTORS.memberWithManage.id
            ? { overrides: [PERMISSIONS.MEMBERS_MANAGE] }
            : {}),
        })),
      { id: SUBJECT_ROW, userId: SUBJECT, projectId: PROJECT.id, roleId: roleId('Member') },
    ],
  })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  // Back to the starting point: the candidate outside, the subject a Member
  await db.projectMember.deleteMany({ where: { projectId: PROJECT.id, userId: CANDIDATE } })
  await db.projectMember.update({
    where: { id: SUBJECT_ROW },
    data: { roleId: roleId('Member') },
  })
})

afterAll(cleanup)

const base = 'http://localhost/api/projects/RANK'

async function add(actor: ActorName, body: Record<string, unknown>) {
  caller.sessionUserId = ACTORS[actor].id
  const response = await addMember(
    new Request(`${base}/members`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: PROJECT.key }) },
  )
  return { status: response.status, body: await response.json() }
}

async function changeRole(actor: ActorName, memberId: string, newRoleId: string) {
  caller.sessionUserId = ACTORS[actor].id
  const response = await patchMember(
    new Request(`${base}/members/${memberId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roleId: newRoleId }),
    }),
    { params: Promise.resolve({ projectId: PROJECT.key, memberId }) },
  )
  return { status: response.status, body: await response.json() }
}

const roleOf = async (userId: string) =>
  (
    await db.projectMember.findUnique({
      where: { userId_projectId: { userId, projectId: PROJECT.id } },
      select: { roleId: true },
    })
  )?.roleId ?? null

describe('adding a member with a role (POST members)', () => {
  describe.each([
    ['by user id', () => ({ userId: CANDIDATE })],
    ['by exact username', () => ({ identifier: CANDIDATE })],
  ])('%s', (_name, named) => {
    it.each(PAIRS)(
      '$actor assigning $role: allowed = $allowed',
      async ({ actor, role, allowed }) => {
        const { status } = await add(actor, { ...named(), roleId: roleId(role) })

        if (allowed) {
          expect(status).toBe(200)
          expect(await roleOf(CANDIDATE)).toBe(roleId(role))
        } else {
          expect(status).toBe(403)
          expect(await roleOf(CANDIDATE)).toBeNull()
        }
      },
    )
  })

  it('says the same whether or not the named account exists', async () => {
    const existing = await add('admin', { identifier: CANDIDATE, roleId: roleId('Owner') })
    const nobody = await add('admin', { identifier: 'rank-nobody', roleId: roleId('Owner') })
    const byId = await add('admin', { userId: 'rank-no-such-id', roleId: roleId('Owner') })

    expect(existing.status).toBe(403)
    expect(existing.body.error).toMatch(/cannot assign/i)
    expect(nobody).toEqual(existing)
    expect(byId).toEqual(existing)
  })

  it('does not count a refused role as a guess at an account', async () => {
    await db.rateLimit.deleteMany({ where: { endpoint: 'projects/members/add' } })

    await add('admin', { identifier: 'rank-nobody', roleId: roleId('Owner') })

    expect(await db.rateLimit.count({ where: { endpoint: 'projects/members/add' } })).toBe(0)
  })
})

describe("changing a member's role (PATCH member) follows the same rule", () => {
  it.each(
    // The subject already is a Member: a change to Member is no change
    PAIRS.filter((pair) => pair.role !== 'Member'),
  )('$actor assigning $role: allowed = $allowed', async ({ actor, role, allowed }) => {
    const { status } = await changeRole(actor, SUBJECT_ROW, roleId(role))

    if (allowed) {
      expect(status).toBe(200)
      expect(await roleOf(SUBJECT)).toBe(roleId(role))
    } else {
      expect(status).toBe(403)
      expect(await roleOf(SUBJECT)).toBe(roleId('Member'))
    }
  })
})

describe('raising your own role', () => {
  it.each([
    ['admin', 'Owner'],
    ['lead', 'Admin'],
    ['lead', 'Owner'],
    ['memberWithManage', 'Lead'],
  ] as const)('is refused: %s to %s', async (actor, role) => {
    const row = await db.projectMember.findUniqueOrThrow({
      where: { userId_projectId: { userId: ACTORS[actor].id, projectId: PROJECT.id } },
      select: { id: true, roleId: true },
    })

    const { status } = await changeRole(actor, row.id, roleId(role))

    expect(status).toBe(400)
    expect(await roleOf(ACTORS[actor].id)).toBe(row.roleId)
  })

  it('cannot be done by leaving and being added back by a peer of the same rank', async () => {
    // Two Leads: neither can give the other (or anyone) the Lead role or above
    await add('owner', { userId: CANDIDATE, roleId: roleId('Member') })

    for (const role of ['Lead', 'Admin', 'Owner'] as const) {
      const row = await db.projectMember.findUniqueOrThrow({
        where: { userId_projectId: { userId: CANDIDATE, projectId: PROJECT.id } },
        select: { id: true },
      })
      expect((await changeRole('lead', row.id, roleId(role))).status).toBe(403)
    }
    expect(await roleOf(CANDIDATE)).toBe(roleId('Member'))
  })
})

describe('Owners and other Owners', () => {
  const OWNER = ACTORS.owner.id
  const SECOND_ROW = 'rank-membership-second-owner'

  /** The project as these tests start: the first Owner, and the candidate as a second one. */
  async function twoOwners() {
    await db.projectMember.deleteMany({
      where: { projectId: PROJECT.id, userId: { in: [OWNER, CANDIDATE] } },
    })
    await db.projectMember.createMany({
      data: [
        {
          id: 'rank-membership-owner',
          userId: OWNER,
          projectId: PROJECT.id,
          roleId: roleId('Owner'),
        },
        { id: SECOND_ROW, userId: CANDIDATE, projectId: PROJECT.id, roleId: roleId('Owner') },
      ],
    })
  }

  async function remove(actorId: string, memberId: string) {
    return caller.scoped.run(actorId, async () => {
      const response = await removeMember(
        new Request(`${base}/members/${memberId}`, { method: 'DELETE' }),
        { params: Promise.resolve({ projectId: PROJECT.key, memberId }) },
      )
      return response.status
    })
  }

  async function demote(actorId: string, memberId: string) {
    return caller.scoped.run(actorId, async () => {
      const response = await patchMember(
        new Request(`${base}/members/${memberId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roleId: roleId('Admin') }),
        }),
        { params: Promise.resolve({ projectId: PROJECT.key, memberId }) },
      )
      return response.status
    })
  }

  const owners = () =>
    db.projectMember.count({ where: { projectId: PROJECT.id, roleId: roleId('Owner') } })

  afterEach(async () => {
    // The first Owner back in place for the tests of the other groups
    await db.projectMember.deleteMany({ where: { projectId: PROJECT.id, userId: OWNER } })
    await db.projectMember.create({
      data: { userId: OWNER, projectId: PROJECT.id, roleId: roleId('Owner') },
    })
  })

  it('an Owner can demote another Owner', async () => {
    await twoOwners()

    expect(await demote(OWNER, SECOND_ROW)).toBe(200)
    expect(await roleOf(CANDIDATE)).toBe(roleId('Admin'))
  })

  it('an Owner can remove another Owner', async () => {
    await twoOwners()

    expect(await remove(OWNER, SECOND_ROW)).toBe(200)
    expect(await roleOf(CANDIDATE)).toBeNull()
  })

  it.each([
    ['admin', ACTORS.admin.id],
    ['lead', ACTORS.lead.id],
  ])('nobody below an Owner can demote or remove one: %s', async (_name, actorId) => {
    await twoOwners()

    expect(await demote(actorId, SECOND_ROW)).toBe(403)
    expect(await remove(actorId, SECOND_ROW)).toBe(403)
    expect(await roleOf(CANDIDATE)).toBe(roleId('Owner'))
  })

  it('an Admin still cannot demote or remove another Admin', async () => {
    await add('owner', { userId: CANDIDATE, roleId: roleId('Admin') })
    const row = await db.projectMember.findUniqueOrThrow({
      where: { userId_projectId: { userId: CANDIDATE, projectId: PROJECT.id } },
      select: { id: true },
    })

    expect(await remove(ACTORS.admin.id, row.id)).toBe(403)
    expect((await changeRole('admin', row.id, roleId('Member'))).status).toBe(403)
    expect(await roleOf(CANDIDATE)).toBe(roleId('Admin'))
  })

  it('the last Owner cannot be removed or demoted, even by a system admin', async () => {
    const row = await db.projectMember.findUniqueOrThrow({
      where: { userId_projectId: { userId: OWNER, projectId: PROJECT.id } },
      select: { id: true },
    })

    expect(await remove(ACTORS.systemAdmin.id, row.id)).toBe(400)
    expect(await demote(ACTORS.systemAdmin.id, row.id)).toBe(400)
    expect(await owners()).toBe(1)
  })

  it('two Owners removing each other at the same moment leave one Owner', async () => {
    for (let round = 0; round < 5; round++) {
      await twoOwners()

      const statuses = await Promise.all([
        remove(OWNER, SECOND_ROW),
        remove(CANDIDATE, 'rank-membership-owner'),
      ])

      expect(statuses.filter((status) => status === 200)).toHaveLength(1)
      expect(await owners()).toBe(1)
    }
  })

  it('two Owners demoting each other at the same moment leave one Owner', async () => {
    for (let round = 0; round < 5; round++) {
      await twoOwners()

      const statuses = await Promise.all([
        demote(OWNER, SECOND_ROW),
        demote(CANDIDATE, 'rank-membership-owner'),
      ])

      expect(statuses.filter((status) => status === 200)).toHaveLength(1)
      expect(await owners()).toBe(1)
    }
  })
})
