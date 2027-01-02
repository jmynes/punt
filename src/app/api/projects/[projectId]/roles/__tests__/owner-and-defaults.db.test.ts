/**
 * The Owner role and "Reset to defaults" (real handlers and test database;
 * only the session is a stand-in).
 *
 * - A reset gives each role its default back whatever order the roles are in,
 *   and every member keeps the role they have.
 * - A project always has one role called "Owner": not renamed, not deleted,
 *   not taken by another role, and not lost through the system defaults.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { PERMISSIONS } from '@/lib/permissions'
import { createDefaultRolesForProject } from '@/lib/permissions/create-default-roles'
import { ROLE_COLORS, ROLE_DESCRIPTIONS, ROLE_PRESETS } from '@/lib/permissions/presets'
import { repairOwnerRoles } from '@/lib/permissions/repair-owner-role'

const caller = vi.hoisted(() => ({ sessionUserId: null as string | null }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('@/lib/auth', () => ({
  auth: vi.fn(async () => (caller.sessionUserId ? { user: { id: caller.sessionUserId } } : null)),
}))

import {
  GET as getSettings,
  PATCH as patchSettings,
  POST as resetSettings,
} from '@/app/api/admin/settings/roles/route'
import { POST as createProject } from '@/app/api/projects/route'
import { DELETE as deleteRole, PATCH as patchRole } from '../[roleId]/route'
import { POST as reorderRoles } from '../reorder/route'
import { POST as resetDefaults } from '../reset-defaults/route'
import { POST as createRole } from '../route'

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 })

const PROJECT = { id: 'ownrole-project', key: 'OWNRL' }
const NEW_KEY = 'OWNRN'
const ACTOR = 'ownrole-admin'
const MEMBERS = ['Owner', 'Admin', 'Member', 'Custom'] as const
const userId = (role: string) => `ownrole-${role.toLowerCase()}-user`
const ALL_USERS = [ACTOR, ...MEMBERS.map(userId)]

let savedDefaults: Prisma.JsonValue = null
const storeDefaults = (value: unknown) =>
  db.systemSettings.upsert({
    where: { id: 'system-settings' },
    update: { defaultRolePermissions: (value as Prisma.InputJsonValue) ?? Prisma.DbNull },
    create: {
      id: 'system-settings',
      defaultRolePermissions: (value as Prisma.InputJsonValue) ?? Prisma.DbNull,
    },
  })

async function cleanup() {
  await db.project.deleteMany({
    where: { OR: [{ id: PROJECT.id }, { key: { startsWith: NEW_KEY } }] },
  })
  await db.user.deleteMany({ where: { id: { in: ALL_USERS } } })
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await cleanup()
  const settings = await db.systemSettings.findUnique({ where: { id: 'system-settings' } })
  savedDefaults = settings?.defaultRolePermissions ?? null
  await db.user.createMany({
    data: ALL_USERS.map((id) => ({
      id,
      username: id,
      name: id,
      passwordHash: 'x',
      isSystemAdmin: id === ACTOR,
    })),
  })
})

/** The three built-in roles and one member of each, as a new project has them. */
beforeEach(async () => {
  caller.sessionUserId = ACTOR
  await storeDefaults(null)
  await db.project.deleteMany({
    where: { OR: [{ id: PROJECT.id }, { key: { startsWith: NEW_KEY } }] },
  })
  await db.project.create({ data: { id: PROJECT.id, name: 'Owner role', key: PROJECT.key } })
  const roles = await createDefaultRolesForProject(PROJECT.id)
  for (const name of ['Owner', 'Admin', 'Member']) await join(name, roles.get(name) as string)
})

afterAll(async () => {
  await cleanup()
  await storeDefaults(savedDefaults)
})

const join = (who: string, roleId: string) =>
  db.projectMember.create({ data: { userId: userId(who), projectId: PROJECT.id, roleId } })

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

const rolesOf = (projectId: string = PROJECT.id) =>
  db.role.findMany({ where: { projectId }, orderBy: [{ position: 'asc' }, { name: 'asc' }] })
const order = async () => (await rolesOf()).map((role) => role.name)
const idOf = async (name: string) =>
  (await rolesOf()).find((role) => role.name === name)?.id as string

/** The role each member has, and whether it holds the Owner's or Admin's permissions. */
async function memberRoles() {
  const members = await db.projectMember.findMany({
    where: { projectId: PROJECT.id },
    select: { userId: true, role: { select: { name: true } } },
  })
  return Object.fromEntries(members.map((member) => [member.userId, member.role.name]))
}

async function reorder(names: string[]) {
  const ids = await Promise.all(names.map(idOf))
  const response = await reorderRoles(request('POST', { roleIds: ids }), params({}))
  expect(response.status).toBe(200)
}
const reset = () => resetDefaults(request('POST'), params({}))
const rename = async (from: string, name: string) =>
  patchRole(request('PATCH', { name }), params({ roleId: await idOf(from) }))

const AS_PRESET = (['Owner', 'Admin', 'Member'] as const).map((name, position) => ({
  name,
  position,
  isDefault: true,
  permissions: [...ROLE_PRESETS[name]],
  color: ROLE_COLORS[name],
  description: ROLE_DESCRIPTIONS[name],
}))

describe('"Reset to defaults" in a project', () => {
  it('puts the roles right after Admin and Member were swapped', async () => {
    await reorder(['Owner', 'Member', 'Admin'])

    const response = await reset()

    expect(response.status).toBe(200)
    expect(await rolesOf()).toMatchObject(AS_PRESET)
    // Nobody changed places with the roles
    expect(await memberRoles()).toEqual({
      [userId('Owner')]: 'Owner',
      [userId('Admin')]: 'Admin',
      [userId('Member')]: 'Member',
    })
  })

  it('works when two roles carry each other’s default name', async () => {
    // (the names of the defaults are swapped, not the roles of the project)
    await storeDefaults({ Admin: { name: 'Crew' }, Member: { name: 'Admin' } })

    expect((await reset()).status).toBe(200)

    // The role called Admin is the default called Admin now
    expect(await memberRoles()).toMatchObject({
      [userId('Owner')]: 'Owner',
      [userId('Admin')]: 'Admin',
      [userId('Member')]: 'Crew',
    })
  })

  it('gives renamed roles their names back', async () => {
    await rename('Member', 'Crew')
    await rename('Admin', 'Member')
    await rename('Crew', 'Admin')

    expect((await reset()).status).toBe(200)

    // Roles go by their name: who is called Admin in the project stays Admin
    expect(await memberRoles()).toEqual({
      [userId('Owner')]: 'Owner',
      [userId('Admin')]: 'Member',
      [userId('Member')]: 'Admin',
    })
    expect(await rolesOf()).toMatchObject(AS_PRESET)
  })

  it('keeps custom roles with members, below the defaults, and deletes the others', async () => {
    const custom = async (name: string) =>
      (
        await db.role.create({
          data: { name, position: 1, permissions: [], projectId: PROJECT.id },
        })
      ).id
    await custom('Unused')
    await join('Custom', await custom('Reviewer'))
    await rename('Admin', 'Chief')
    await db.role.updateMany({
      where: { projectId: PROJECT.id, name: 'Reviewer' },
      data: { name: 'Admin' },
    })

    expect((await reset()).status).toBe(200)

    expect(await order()).toEqual(['Owner', 'Admin', 'Member', 'Admin (2)'])
    expect(await memberRoles()).toMatchObject({
      [userId('Admin')]: 'Admin',
      [userId('Custom')]: 'Admin (2)',
    })
    expect((await rolesOf()).map((role) => role.position)).toEqual([0, 1, 2, 3])
  })

  it('applies the custom default roles in their order, twice with the same result', async () => {
    await storeDefaults({
      _customRoles: [{ id: 'c1', name: 'Reviewer', permissions: [], position: 1.5 }],
    })

    expect((await reset()).status).toBe(200)
    const first = await rolesOf()
    expect(first.map((role) => role.name)).toEqual(['Owner', 'Admin', 'Reviewer', 'Member'])
    expect((await reset()).status).toBe(200)
    expect((await rolesOf()).map((role) => role.id)).toEqual(first.map((role) => role.id))
  })
})

describe('the Owner role of a project', () => {
  it('is not renamed, and no other role gets its name in any case', async () => {
    expect((await rename('Owner', 'Captain')).status).toBe(400)
    for (const name of ['Owner', 'owner', ' OWNER ']) {
      expect((await rename('Admin', name)).status).toBe(400)
      const created = await createRole(
        request('POST', { name, color: '#123456', permissions: [] }),
        params({}),
      )
      expect(created.status).toBe(400)
    }
    expect(await order()).toEqual(['Owner', 'Admin', 'Member'])
  })

  it('is not deleted, even when it is not marked as a built-in role', async () => {
    await db.projectMember.deleteMany({ where: { projectId: PROJECT.id } })
    await db.role.updateMany({
      where: { projectId: PROJECT.id, name: 'Owner' },
      data: { isDefault: false },
    })

    const response = await deleteRole(request('DELETE'), params({ roleId: await idOf('Owner') }))

    expect(response.status).toBe(400)
    expect(await order()).toContain('Owner')
  })

  it('can be given its name back, and only the role that lost it', async () => {
    await db.role.updateMany({
      where: { projectId: PROJECT.id, name: 'Owner' },
      data: { name: 'Captain' },
    })
    await rename('Admin', 'Chief')

    expect((await rename('Chief', 'Owner')).status).toBe(400)
    expect((await rename('Captain', 'Owner')).status).toBe(200)
    expect((await memberRoles())[userId('Owner')]).toBe('Owner')
  })
})

describe('the default roles of new projects', () => {
  const save = (body: unknown) => patchSettings(request('PATCH', body))

  it('refuse another name for the Owner role, and its name for another role', async () => {
    const custom = { id: 'c1', permissions: [], color: '#123456', description: '', position: 3 }
    for (const body of [
      { Owner: { name: 'Captain' } },
      { Owner: { name: 'owner' } },
      { Admin: { name: 'owner' } },
      { customRoles: [{ ...custom, name: 'OWNER' }] },
      { Admin: { name: 'Member' } },
      { customRoles: [{ ...custom, name: 'Admin' }] },
    ]) {
      expect((await save(body)).status).toBe(400)
    }
    const stored = await db.systemSettings.findUnique({ where: { id: 'system-settings' } })
    expect(stored?.defaultRolePermissions).toBeNull()
  })

  it('keep the custom roles when a request does not mention them', async () => {
    const reviewer = {
      id: 'c1',
      name: 'Reviewer',
      permissions: [],
      color: '#123456',
      description: '',
      position: 3,
    }
    expect((await save({ customRoles: [reviewer] })).status).toBe(200)
    expect((await save({ Owner: { name: 'Owner', color: '#ff0000' } })).status).toBe(200)

    const { roleSettings, customRoles } = await (await getSettings()).json()
    expect(customRoles).toEqual([reviewer])
    expect(roleSettings.Owner).toMatchObject({ name: 'Owner', color: '#ff0000', position: 0 })

    expect((await resetSettings(request('POST'))).status).toBe(200)
    expect((await (await getSettings()).json()).customRoles).toEqual([])
  })

  it('make a project with an Owner role even from settings in which it was renamed', async () => {
    await storeDefaults({
      Owner: { name: 'Captain', position: 2, color: '#ff0000' },
      Admin: { name: 'Owner', position: 0 },
      Member: { name: 'Member', position: 1 },
      _customRoles: [
        { id: 'c1', name: 'owner', permissions: [PERMISSIONS.TICKETS_CREATE] },
        { id: 'c2', name: 'Member', permissions: [] },
      ],
    })

    const response = await createProject(
      request('POST', { name: 'New', key: NEW_KEY, color: '#123456' }),
    )

    expect(response.status).toBe(201)
    const { id } = await response.json()
    const roles = await rolesOf(id)
    expect(roles.map((role) => role.name)).toEqual([
      'Owner',
      'Admin',
      'Member',
      'Custom role',
      'Member (2)',
    ])
    expect(roles[0]).toMatchObject({ color: '#ff0000', permissions: [...ROLE_PRESETS.Owner] })
    const creator = await db.projectMember.findUnique({
      where: { userId_projectId: { userId: ACTOR, projectId: id } },
      include: { role: true },
    })
    expect(creator?.role.name).toBe('Owner')

    // The same settings through "Reset to defaults"
    expect((await reset()).status).toBe(200)
    expect((await memberRoles())[userId('Owner')]).toBe('Owner')
  })
})

describe('repairOwnerRoles', () => {
  const run = () => db.$transaction((tx) => repairOwnerRoles(tx))

  it('renames the role that is the Owner role under another name, once', async () => {
    await db.role.updateMany({
      where: { projectId: PROJECT.id, name: 'Owner' },
      data: { name: 'Captain' },
    })

    expect((await run()).repaired).toContainEqual({ key: PROJECT.key, previousName: 'Captain' })
    expect((await memberRoles())[userId('Owner')]).toBe('Owner')
    expect((await run()).repaired).toEqual([])
  })

  it('makes nobody an Owner by a guess', async () => {
    // Nothing says that the remaining renamed role owned the project
    await db.role.deleteMany({ where: { projectId: PROJECT.id, name: 'Owner' } })
    await rename('Admin', 'Moderator')

    expect((await run()).unresolved).toContain(PROJECT.key)
    expect(await order()).toEqual(['Moderator', 'Member'])
  })
})
