/**
 * What `members.admin` lets its holder do (real handlers and test database;
 * only the session is a stand-in).
 *
 * The permission covers roles and per-member permission overrides. It is
 * bounded by its holder's rank and by what the holder may do themselves:
 *
 * - a permission is given, to a role or as an override, only by someone who
 *   holds it;
 * - a role is created, edited, deleted or moved only below the holder's own
 *   rank, and a member's overrides are changed only for a member below it (or
 *   for oneself, which by the first rule gains nothing);
 * - an Owner also acts on the Owner role and on other Owners;
 * - a system admin is not bound.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { ALL_PERMISSIONS, PERMISSIONS } from '@/lib/permissions'
import { ROLE_PRESETS } from '@/lib/permissions/presets'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import { PATCH as patchMember } from '../../members/[memberId]/route'
import { DELETE as deleteRoleRoute, PATCH as patchRole } from '../[roleId]/route'
import { POST as reorderRoute } from '../reorder/route'
import { POST as resetDefaults } from '../reset-defaults/route'
import { POST as createRoleRoute } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'bounds-project', key: 'BOUND' }

const ROLES = [
  { id: 'bounds-role-owner', name: 'Owner', position: 0, permissions: ROLE_PRESETS.Owner },
  { id: 'bounds-role-admin', name: 'Admin', position: 1, permissions: ROLE_PRESETS.Admin },
  { id: 'bounds-role-lead', name: 'Lead', position: 2, permissions: [PERMISSIONS.TICKETS_CREATE] },
  { id: 'bounds-role-member', name: 'Member', position: 3, permissions: ROLE_PRESETS.Member },
  { id: 'bounds-role-guest', name: 'Guest', position: 4, permissions: [] },
  { id: 'bounds-role-visitor', name: 'Visitor', position: 5, permissions: [] },
] as const
type RoleName = (typeof ROLES)[number]['name']
const roleId = (name: RoleName) => ROLES.find((role) => role.name === name)?.id as string

/** What the delegate holds: the Member role and these overrides. */
const DELEGATE_OVERRIDES = [PERMISSIONS.MEMBERS_ADMIN, PERMISSIONS.LABELS_MANAGE]

const PEOPLE = {
  owner: { id: 'bounds-owner', role: 'Owner' },
  secondOwner: { id: 'bounds-owner-2', role: 'Owner' },
  admin: { id: 'bounds-admin', role: 'Admin' },
  /** A Member who was given `members.admin` (and one more) as overrides */
  delegate: { id: 'bounds-delegate', role: 'Member' },
  /** Another Member: the delegate's equal */
  peer: { id: 'bounds-peer', role: 'Member' },
  /** Below the delegate */
  guest: { id: 'bounds-guest', role: 'Guest' },
  systemAdmin: { id: 'bounds-sysadmin', role: null },
} as const
type Person = keyof typeof PEOPLE
const memberRow = (person: Person) => `bounds-membership-${person}`

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.user.deleteMany({ where: { id: { in: Object.values(PEOPLE).map((p) => p.id) } } })
}

/** Roles and memberships as every test starts with them. */
async function seedProject() {
  await db.project.deleteMany({ where: { id: PROJECT.id } })
  await db.project.create({ data: { id: PROJECT.id, name: 'Bounds', key: PROJECT.key } })
  await db.role.createMany({
    data: ROLES.map((role) => ({
      id: role.id,
      name: role.name,
      position: role.position,
      permissions: [...role.permissions],
      isDefault: ['Owner', 'Admin', 'Member'].includes(role.name),
      projectId: PROJECT.id,
    })),
  })
  await db.projectMember.createMany({
    data: (Object.keys(PEOPLE) as Person[])
      .filter((person) => PEOPLE[person].role !== null)
      .map((person) => ({
        id: memberRow(person),
        userId: PEOPLE[person].id,
        projectId: PROJECT.id,
        roleId: roleId(PEOPLE[person].role as RoleName),
        ...(person === 'delegate' ? { overrides: [...DELEGATE_OVERRIDES] } : {}),
      })),
  })
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  await db.user.createMany({
    data: Object.values(PEOPLE).map(({ id }) => ({
      id,
      username: id,
      name: `Person ${id}`,
      email: `${id}@bounds.example`,
      passwordHash: 'x',
      isSystemAdmin: id === PEOPLE.systemAdmin.id,
    })),
  })
})

beforeEach(seedProject)
afterAll(cleanup)

const base = 'http://localhost/api/projects/BOUND'
const json = (method: string, body?: unknown) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const projectParams = { params: Promise.resolve({ projectId: PROJECT.key }) }

async function setOverrides(actor: Person, target: Person, overrides: string[] | null) {
  caller.sessionUserId = PEOPLE[actor].id
  const memberId = memberRow(target)
  const response = await patchMember(
    new Request(`${base}/members/${memberId}`, json('PATCH', { overrides })),
    { params: Promise.resolve({ projectId: PROJECT.key, memberId }) },
  )
  return response.status
}

const overridesOf = async (person: Person) =>
  ((await db.projectMember.findUnique({ where: { id: memberRow(person) } }))?.overrides ??
    []) as string[]

async function createRole(actor: Person, permissions: string[], name = 'Fresh') {
  caller.sessionUserId = PEOPLE[actor].id
  const response = await createRoleRoute(
    new Request(`${base}/roles`, json('POST', { name, color: '#123456', permissions })),
    projectParams,
  )
  return response.status
}

async function editRole(actor: Person, role: RoleName, body: Record<string, unknown>) {
  caller.sessionUserId = PEOPLE[actor].id
  const response = await patchRole(
    new Request(`${base}/roles/${roleId(role)}`, json('PATCH', body)),
    { params: Promise.resolve({ projectId: PROJECT.key, roleId: roleId(role) }) },
  )
  return response.status
}

async function deleteRole(actor: Person, role: RoleName) {
  caller.sessionUserId = PEOPLE[actor].id
  const response = await deleteRoleRoute(
    new Request(`${base}/roles/${roleId(role)}`, json('DELETE')),
    {
      params: Promise.resolve({ projectId: PROJECT.key, roleId: roleId(role) }),
    },
  )
  return response.status
}

async function reorder(actor: Person, names: RoleName[]) {
  caller.sessionUserId = PEOPLE[actor].id
  const response = await reorderRoute(
    new Request(`${base}/roles/reorder`, json('POST', { roleIds: names.map(roleId) })),
    projectParams,
  )
  return response.status
}

async function reset(actor: Person) {
  caller.sessionUserId = PEOPLE[actor].id
  const response = await resetDefaults(
    new Request(`${base}/roles/reset-defaults`, json('POST')),
    projectParams,
  )
  return response.status
}

const roleRow = (name: RoleName) => db.role.findUnique({ where: { id: roleId(name) } })
const order = async () =>
  (
    await db.role.findMany({
      where: { projectId: PROJECT.id },
      orderBy: { position: 'asc' },
      select: { name: true },
    })
  ).map((role) => role.name)

const ORDER: RoleName[] = ['Owner', 'Admin', 'Lead', 'Member', 'Guest', 'Visitor']

describe('permission overrides', () => {
  it('a holder cannot give themselves a permission they lack', async () => {
    expect(await setOverrides('delegate', 'delegate', [...ALL_PERMISSIONS])).toBe(403)
    expect(
      await setOverrides('delegate', 'delegate', [
        ...DELEGATE_OVERRIDES,
        PERMISSIONS.PROJECT_DELETE,
      ]),
    ).toBe(403)
    expect(await overridesOf('delegate')).toEqual(DELEGATE_OVERRIDES)
  })

  it('a holder may keep or give up their own overrides', async () => {
    expect(await setOverrides('delegate', 'delegate', [...DELEGATE_OVERRIDES])).toBe(200)
    expect(await setOverrides('delegate', 'delegate', [PERMISSIONS.MEMBERS_ADMIN])).toBe(200)
    expect(await overridesOf('delegate')).toEqual([PERMISSIONS.MEMBERS_ADMIN])
  })

  it('a holder gives a member below them only what they hold', async () => {
    expect(await setOverrides('delegate', 'guest', [PERMISSIONS.PROJECT_DELETE])).toBe(403)
    expect(await overridesOf('guest')).toEqual([])

    // From the role, and from the holder's own overrides
    expect(
      await setOverrides('delegate', 'guest', [
        PERMISSIONS.TICKETS_CREATE,
        PERMISSIONS.LABELS_MANAGE,
      ]),
    ).toBe(200)
    expect(await overridesOf('guest')).toEqual([
      PERMISSIONS.TICKETS_CREATE,
      PERMISSIONS.LABELS_MANAGE,
    ])
  })

  it('a holder may keep or take away an override they could not have given', async () => {
    await db.projectMember.update({
      where: { id: memberRow('guest') },
      data: { overrides: [PERMISSIONS.PROJECT_DELETE] },
    })

    expect(
      await setOverrides('delegate', 'guest', [
        PERMISSIONS.PROJECT_DELETE,
        PERMISSIONS.TICKETS_CREATE,
      ]),
    ).toBe(200)
    expect(await setOverrides('delegate', 'guest', [])).toBe(200)
    expect(await overridesOf('guest')).toEqual([])
  })

  it.each(['peer', 'admin', 'owner'] as const)(
    'a holder cannot change the overrides of %s, who does not rank below them',
    async (target) => {
      expect(await setOverrides('delegate', target, [PERMISSIONS.TICKETS_CREATE])).toBe(403)
      expect(await setOverrides('delegate', target, [])).toBe(403)
      expect(await overridesOf(target)).toEqual([])
    },
  )

  it('an Owner gives any permission to anyone, another Owner included', async () => {
    expect(await setOverrides('owner', 'guest', [...ALL_PERMISSIONS])).toBe(200)
    expect(await setOverrides('owner', 'secondOwner', [PERMISSIONS.PROJECT_DELETE])).toBe(200)
    expect(await setOverrides('owner', 'owner', [PERMISSIONS.PROJECT_DELETE])).toBe(200)
  })

  it('a system admin gives any permission to anyone', async () => {
    expect(await setOverrides('systemAdmin', 'owner', [...ALL_PERMISSIONS])).toBe(200)
    expect(await setOverrides('systemAdmin', 'guest', [...ALL_PERMISSIONS])).toBe(200)
  })

  it('without members.admin nothing changes', async () => {
    expect(await setOverrides('admin', 'guest', [PERMISSIONS.TICKETS_CREATE])).toBe(403)
    expect(await setOverrides('peer', 'peer', [])).toBe(403)
  })
})

describe('roles', () => {
  it('a holder creates a role only with permissions they hold', async () => {
    expect(await createRole('delegate', [PERMISSIONS.PROJECT_DELETE])).toBe(403)
    expect(await createRole('delegate', [...ALL_PERMISSIONS])).toBe(403)
    expect(await db.role.count({ where: { projectId: PROJECT.id } })).toBe(ROLES.length)

    expect(
      await createRole('delegate', [PERMISSIONS.TICKETS_CREATE, PERMISSIONS.LABELS_MANAGE]),
    ).toBe(201)
    // At the bottom: below its maker
    expect((await order()).at(-1)).toBe('Fresh')
  })

  it('a holder edits a role below them, adding only permissions they hold', async () => {
    expect(await editRole('delegate', 'Guest', { description: 'Read only' })).toBe(200)
    expect(await editRole('delegate', 'Guest', { permissions: [PERMISSIONS.LABELS_MANAGE] })).toBe(
      200,
    )
    expect(await editRole('delegate', 'Guest', { permissions: [PERMISSIONS.PROJECT_DELETE] })).toBe(
      403,
    )
    expect((await roleRow('Guest'))?.permissions).toEqual([PERMISSIONS.LABELS_MANAGE])
  })

  it('a holder may keep or remove a permission the role already had', async () => {
    await db.role.update({
      where: { id: roleId('Guest') },
      data: { permissions: [PERMISSIONS.SPRINTS_MANAGE] },
    })

    expect(
      await editRole('delegate', 'Guest', {
        permissions: [PERMISSIONS.SPRINTS_MANAGE, PERMISSIONS.TICKETS_CREATE],
      }),
    ).toBe(200)
    expect(await editRole('delegate', 'Guest', { permissions: [] })).toBe(200)
  })

  it.each(['Member', 'Lead', 'Admin', 'Owner'] as const)(
    'a holder cannot edit or delete %s, which does not rank below them',
    async (role) => {
      const before = await roleRow(role)
      expect(await editRole('delegate', role, { description: 'Mine now' })).toBe(403)
      expect(await editRole('delegate', role, { permissions: [] })).toBe(403)
      expect(await deleteRole('delegate', role)).toBe(403)
      expect(await roleRow(role)).toEqual(before)
    },
  )

  it('a holder deletes a role below them', async () => {
    expect(await deleteRole('delegate', 'Visitor')).toBe(200)
    expect(await roleRow('Visitor')).toBeNull()
  })

  it('a holder cannot move a role up to or past their own rank with PATCH', async () => {
    for (const position of [0, 1, 3]) {
      expect(await editRole('delegate', 'Guest', { position })).toBe(403)
    }
    expect((await roleRow('Guest'))?.position).toBe(4)
  })

  it('a holder reorders only the roles below them', async () => {
    expect(
      await reorder('delegate', ['Owner', 'Admin', 'Lead', 'Member', 'Visitor', 'Guest']),
    ).toBe(200)
    expect(await order()).toEqual(['Owner', 'Admin', 'Lead', 'Member', 'Visitor', 'Guest'])

    // Their own role, a role above them, a lower role moved above them
    for (const names of [
      ['Owner', 'Admin', 'Lead', 'Guest', 'Member', 'Visitor'],
      ['Owner', 'Lead', 'Admin', 'Member', 'Guest', 'Visitor'],
      ['Guest', 'Owner', 'Admin', 'Lead', 'Member', 'Visitor'],
    ] as RoleName[][]) {
      expect(await reorder('delegate', names)).toBe(403)
    }
    expect(await order()).toEqual(['Owner', 'Admin', 'Lead', 'Member', 'Visitor', 'Guest'])
  })

  it('a reorder names every role of the project once, whoever asks', async () => {
    for (const actor of ['delegate', 'owner', 'systemAdmin'] as const) {
      expect(await reorder(actor, ['Guest'])).toBe(400)
      expect(await reorder(actor, [...ORDER, 'Guest'])).toBe(400)
    }
    expect(await order()).toEqual(ORDER)
  })

  it('a holder below the top cannot reset the roles to the defaults', async () => {
    const before = await db.role.findMany({
      where: { projectId: PROJECT.id },
      orderBy: { id: 'asc' },
    })
    expect(await reset('delegate')).toBe(403)
    expect(
      await db.role.findMany({ where: { projectId: PROJECT.id }, orderBy: { id: 'asc' } }),
    ).toEqual(before)
  })

  it('an Owner edits every role, the Owner role included, and reorders', async () => {
    expect(await editRole('owner', 'Owner', { description: 'The top' })).toBe(200)
    expect(await editRole('owner', 'Admin', { permissions: [...ALL_PERMISSIONS] })).toBe(200)
    expect(await reorder('owner', ['Owner', 'Lead', 'Admin', 'Member', 'Visitor', 'Guest'])).toBe(
      200,
    )
    expect(await createRole('owner', [...ALL_PERMISSIONS])).toBe(201)
    expect(await deleteRole('owner', 'Visitor')).toBe(200)
  })

  it('a system admin is not bound', async () => {
    expect(await editRole('systemAdmin', 'Owner', { description: 'Checked' })).toBe(200)
    expect(
      await reorder('systemAdmin', ['Admin', 'Owner', 'Lead', 'Member', 'Guest', 'Visitor']),
    ).toBe(200)
    expect(await createRole('systemAdmin', [...ALL_PERMISSIONS])).toBe(201)
    expect(await deleteRole('systemAdmin', 'Visitor')).toBe(200)
  })

  it.each(['owner', 'systemAdmin'] as const)(
    '%s resets the roles to the defaults',
    async (actor) => {
      await db.role.update({ where: { id: roleId('Admin') }, data: { permissions: [] } })

      expect(await reset(actor)).toBe(200)
      expect((await roleRow('Admin'))?.permissions).toEqual(ROLE_PRESETS.Admin)
    },
  )

  it.each(['owner', 'systemAdmin'] as const)(
    'the Owner role keeps its name, which is what makes its holders Owners (%s)',
    async (actor) => {
      expect(await editRole(actor, 'Owner', { name: 'Boss' })).toBe(400)
      expect((await roleRow('Owner'))?.name).toBe('Owner')
      // Saved with its own name, as the role editor does
      expect(await editRole(actor, 'Owner', { name: 'Owner', color: '#abcdef' })).toBe(200)
    },
  )
})
