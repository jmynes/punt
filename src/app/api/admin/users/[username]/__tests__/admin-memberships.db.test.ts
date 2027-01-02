/**
 * Integration tests for the project memberships that "Make admin" creates,
 * and for undoing them (real test database, auth mocked).
 *
 * The requests carry what the admin Users page sends: no credentials, and the
 * grant from a password confirmation made a moment ago (see reauth.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestDuringChange } from '@/__tests__/utils/interleave'
import { db } from '@/lib/db'
import { lockProjectMemberships } from '@/lib/project-owners'

const ACTOR_ID = 'admin-memberships-actor'
const TARGET_ID = 'admin-memberships-target'
const OTHER_ID = 'admin-memberships-other'
const TARGET_USERNAME = 'admin-memberships-target'
const PROJECT_IDS = ['admin-memberships-p1', 'admin-memberships-p2', 'admin-memberships-p3']

vi.mock('@/lib/auth-helpers', () => ({
  requireSystemAdmin: vi.fn().mockResolvedValue({ id: 'admin-memberships-actor' }),
  getSessionBinding: vi.fn().mockResolvedValue({
    userId: 'admin-memberships-actor',
    sessionId: 'admin-memberships-session',
  }),
}))

import { deleteUserAccount } from '@/lib/account-deletion'
import { encodeReauthGrant, reauthGrantCookieName } from '@/lib/reauth'
import { PATCH } from '../route'

/** The cookie a password confirmation by the actor, in this session, just set. */
function grantCookie() {
  const now = Date.now()
  const grant = encodeReauthGrant({
    uid: ACTOR_ID,
    sid: 'admin-memberships-session',
    purpose: 'admin-users',
    pca: 0,
    iat: now,
    exp: now + 60_000,
  })
  return `${reauthGrantCookieName('admin-users')}=${grant}`
}

async function patchUser(body: Record<string, unknown>) {
  const response = await PATCH(
    new Request('http://localhost/api', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: grantCookie() },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ username: TARGET_USERNAME }) },
  )
  return { status: response.status, body: await response.json() }
}

/** The target's memberships in the test projects, as comparable rows. */
async function targetMemberships() {
  const rows = await db.projectMember.findMany({
    where: { userId: TARGET_ID, projectId: { in: PROJECT_IDS } },
    select: { id: true, projectId: true, roleId: true },
    orderBy: { projectId: 'asc' },
  })
  return rows
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: PROJECT_IDS } } })
  await db.user.deleteMany({ where: { id: { in: [ACTOR_ID, TARGET_ID, OTHER_ID] } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const ROLE_NAMES = ['Owner', 'Admin', 'Member'] as const
type RoleName = (typeof ROLE_NAMES)[number]
const roleId = (projectId: string, name: RoleName) => `${projectId}-${name.toLowerCase()}`

describe('PATCH /api/admin/users/[username]: system admin memberships', () => {
  beforeEach(async () => {
    vi.stubEnv('AUTH_SECRET', 'admin-memberships-test-secret')
    await cleanup()
    await db.user.createMany({
      data: [
        {
          id: ACTOR_ID,
          username: 'admin-memberships-actor',
          name: 'Actor',
          passwordHash: 'x',
          isSystemAdmin: true,
        },
        { id: TARGET_ID, username: TARGET_USERNAME, name: 'Target', passwordHash: 'x' },
        { id: OTHER_ID, username: 'admin-memberships-other', name: 'Other', passwordHash: 'x' },
      ],
    })
    await db.project.createMany({
      data: PROJECT_IDS.map((id, index) => ({
        id,
        name: `Admin memberships ${index + 1}`,
        key: `ADMM${index + 1}`,
      })),
    })
    await db.role.createMany({
      data: PROJECT_IDS.flatMap((projectId) =>
        ROLE_NAMES.map((name, position) => ({
          id: roleId(projectId, name),
          name,
          projectId,
          isDefault: true,
          position,
        })),
      ),
    })
    // p1: not a member. p2: Member. p3: Owner.
    await db.projectMember.createMany({
      data: [
        { userId: TARGET_ID, projectId: PROJECT_IDS[1], roleId: roleId(PROJECT_IDS[1], 'Member') },
        { userId: TARGET_ID, projectId: PROJECT_IDS[2], roleId: roleId(PROJECT_IDS[2], 'Owner') },
      ],
    })
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await cleanup()
  })

  it('reports the memberships it created and the roles it changed', async () => {
    const before = await targetMemberships()

    const { status, body } = await patchUser({ isSystemAdmin: true })

    expect(status).toBe(200)
    const after = await targetMemberships()
    const created = after.find((m) => m.projectId === PROJECT_IDS[0])
    const promoted = after.find((m) => m.projectId === PROJECT_IDS[1])
    expect(created?.roleId).toBe(roleId(PROJECT_IDS[0], 'Admin'))
    expect(promoted?.roleId).toBe(roleId(PROJECT_IDS[1], 'Admin'))
    expect(after.find((m) => m.projectId === PROJECT_IDS[2])).toEqual(before[1])

    expect(body.membershipChanges.created).toContain(created?.id)
    expect(body.membershipChanges.promoted).toContainEqual({
      membershipId: promoted?.id,
      previousRoleId: roleId(PROJECT_IDS[1], 'Member'),
    })
    // The Owner membership was not touched, so it is not reported
    const reportedIds = [
      ...body.membershipChanges.created,
      ...body.membershipChanges.promoted.map((p: { membershipId: string }) => p.membershipId),
    ]
    expect(reportedIds).not.toContain(before[1].id)
  })

  it('undo restores the exact previous memberships', async () => {
    const before = await targetMemberships()
    const { body: promotedBody } = await patchUser({ isSystemAdmin: true })

    const { status } = await patchUser({
      isSystemAdmin: false,
      revertMemberships: promotedBody.membershipChanges,
    })

    expect(status).toBe(200)
    expect(await targetMemberships()).toEqual(before)
    const user = await db.user.findUnique({ where: { id: TARGET_ID } })
    expect(user?.isSystemAdmin).toBe(false)
  })

  it('a plain "Remove admin" keeps the memberships', async () => {
    await patchUser({ isSystemAdmin: true })
    const asAdmin = await targetMemberships()

    const { status } = await patchUser({ isSystemAdmin: false })

    expect(status).toBe(200)
    expect(await targetMemberships()).toEqual(asAdmin)
  })

  it('never reverts memberships of another user or roles of another project', async () => {
    const otherMembership = await db.projectMember.create({
      data: {
        userId: OTHER_ID,
        projectId: PROJECT_IDS[0],
        roleId: roleId(PROJECT_IDS[0], 'Admin'),
      },
    })
    const { body: promotedBody } = await patchUser({ isSystemAdmin: true })
    const asAdmin = await targetMemberships()
    const promotedId = promotedBody.membershipChanges.promoted[0].membershipId

    await patchUser({
      isSystemAdmin: false,
      revertMemberships: {
        created: [otherMembership.id],
        // A role from a different project than the membership
        promoted: [{ membershipId: promotedId, previousRoleId: roleId(PROJECT_IDS[2], 'Member') }],
      },
    })

    expect(await db.projectMember.findUnique({ where: { id: otherMembership.id } })).not.toBeNull()
    expect(await targetMemberships()).toEqual(asAdmin)
  })

  it('ignores revertMemberships when the request does not remove admin', async () => {
    const { body: promotedBody } = await patchUser({ isSystemAdmin: true })
    const asAdmin = await targetMemberships()

    await patchUser({ name: 'Renamed', revertMemberships: promotedBody.membershipChanges })

    expect(await targetMemberships()).toEqual(asAdmin)
  })

  describe('undo of "Remove admin" (keepMemberships)', () => {
    /** Promote, remove two memberships by hand, then "Remove admin". */
    async function demotedWithManualChanges() {
      await patchUser({ isSystemAdmin: true })
      // An admin of the projects takes the user out of p1 and lowers p2 by hand
      await db.projectMember.deleteMany({ where: { userId: TARGET_ID, projectId: PROJECT_IDS[0] } })
      await db.projectMember.updateMany({
        where: { userId: TARGET_ID, projectId: PROJECT_IDS[1] },
        data: { roleId: roleId(PROJECT_IDS[1], 'Member') },
      })
      await patchUser({ isSystemAdmin: false })
      return targetMemberships()
    }

    it('restores the admin flag and leaves the memberships exactly as they are', async () => {
      const afterDemotion = await demotedWithManualChanges()
      expect(afterDemotion.map((m) => m.projectId)).toEqual([PROJECT_IDS[1], PROJECT_IDS[2]])

      const { status, body } = await patchUser({ isSystemAdmin: true, keepMemberships: true })

      expect(status).toBe(200)
      expect(body.isSystemAdmin).toBe(true)
      expect((await db.user.findUnique({ where: { id: TARGET_ID } }))?.isSystemAdmin).toBe(true)
      expect(await targetMemberships()).toEqual(afterDemotion)
      // Nothing was created or changed, so there is nothing to report for an undo
      expect(body.membershipChanges).toBeUndefined()
    })

    it('a promotion without the flag still adds the user to every project', async () => {
      await demotedWithManualChanges()

      const { status, body } = await patchUser({ isSystemAdmin: true })

      expect(status).toBe(200)
      const after = await targetMemberships()
      expect(after.map((m) => m.projectId)).toEqual(PROJECT_IDS)
      expect(after[0].roleId).toBe(roleId(PROJECT_IDS[0], 'Admin'))
      expect(after[1].roleId).toBe(roleId(PROJECT_IDS[1], 'Admin'))
      expect(body.membershipChanges.created).toHaveLength(1)
      expect(body.membershipChanges.promoted).toHaveLength(1)
    })

    it('keepMemberships: false behaves like a plain promotion', async () => {
      const { status, body } = await patchUser({ isSystemAdmin: true, keepMemberships: false })

      expect(status).toBe(200)
      expect((await targetMemberships()).map((m) => m.projectId)).toEqual(PROJECT_IDS)
      expect(body.membershipChanges.created).toHaveLength(1)
    })

    it.each([
      ['a string', 'true'],
      ['a number', 1],
      ['null', null],
      ['an object', { yes: true }],
    ])('rejects keepMemberships given as %s', async (_name, value) => {
      const before = await targetMemberships()

      const { status, body } = await patchUser({ isSystemAdmin: true, keepMemberships: value })

      expect(status).toBe(400)
      expect(body.error).toBe('Invalid request data')
      expect((await db.user.findUnique({ where: { id: TARGET_ID } }))?.isSystemAdmin).toBe(false)
      expect(await targetMemberships()).toEqual(before)
    })

    it.each([
      ['removing admin', { isSystemAdmin: false, keepMemberships: true }],
      ['another change', { name: 'Renamed', keepMemberships: true }],
    ])('rejects keepMemberships sent with %s', async (_name, body) => {
      await patchUser({ isSystemAdmin: true })
      const asAdmin = await targetMemberships()

      const { status } = await patchUser(body)

      expect(status).toBe(400)
      const user = await db.user.findUnique({ where: { id: TARGET_ID } })
      expect(user?.isSystemAdmin).toBe(true)
      expect(user?.name).toBe('Target')
      expect(await targetMemberships()).toEqual(asAdmin)
    })
  })

  describe('undo of "Make admin" and the last Owner of a project', () => {
    const [P1, P2] = PROJECT_IDS
    const ownersOf = (projectId: string) =>
      db.projectMember.findMany({
        where: { projectId, role: { name: 'Owner' } },
        select: { userId: true },
      })
    const makeOwner = (userId: string, projectId: string) =>
      db.projectMember.upsert({
        where: { userId_projectId: { userId, projectId } },
        update: { roleId: roleId(projectId, 'Owner') },
        create: { userId, projectId, roleId: roleId(projectId, 'Owner') },
      })

    /** The target was made an admin, and then an Owner of p1 (joined) and p2 (raised). */
    async function promotedToOwner() {
      const { body } = await patchUser({ isSystemAdmin: true })
      await makeOwner(TARGET_ID, P1)
      await makeOwner(TARGET_ID, P2)
      return { isSystemAdmin: false, revertMemberships: body.membershipChanges }
    }

    it('leaves the only Owner of a project their role, and says so', async () => {
      const undo = await promotedToOwner()

      const { status, body } = await patchUser(undo)

      expect(status).toBe(200)
      expect(body.isSystemAdmin).toBe(false)
      expect(body.ownedProjectsKept).toEqual(['ADMM1', 'ADMM2'])
      expect(await ownersOf(P1)).toEqual([{ userId: TARGET_ID }])
      expect(await ownersOf(P2)).toEqual([{ userId: TARGET_ID }])
    })

    it('takes the role back where another Owner is there', async () => {
      const undo = await promotedToOwner()
      await makeOwner(OTHER_ID, P1)
      await makeOwner(OTHER_ID, P2)

      const { body } = await patchUser(undo)

      expect(body.ownedProjectsKept).toBeUndefined()
      expect(await ownersOf(P1)).toEqual([{ userId: OTHER_ID }])
      expect(await ownersOf(P2)).toEqual([{ userId: OTHER_ID }])
    })

    it('waits for the other Owner who is stepping down, and then keeps this one', async () => {
      const undo = await promotedToOwner()
      await makeOwner(OTHER_ID, P1)
      await makeOwner(OTHER_ID, P2)

      const { body } = await requestDuringChange(
        P2,
        async (tx) => {
          await lockProjectMemberships(tx, [P2])
          await tx.projectMember.updateMany({
            where: { userId: OTHER_ID, projectId: P2 },
            data: { roleId: roleId(P2, 'Member') },
          })
        },
        () => patchUser(undo),
      )

      expect(body.ownedProjectsKept).toEqual(['ADMM2'])
      expect(await ownersOf(P2)).toEqual([{ userId: TARGET_ID }])
    })

    it('an account deleted or a role given up at the same moment never leaves a project ownerless', async () => {
      for (let round = 0; round < 6; round++) {
        await db.user.upsert({
          where: { id: OTHER_ID },
          update: {},
          create: {
            id: OTHER_ID,
            username: 'admin-memberships-other',
            name: 'Other',
            passwordHash: 'x',
          },
        })
        await db.projectMember.deleteMany({ where: { projectId: { in: [P1, P2] } } })
        await db.user.update({ where: { id: TARGET_ID }, data: { isSystemAdmin: false } })
        const undo = await promotedToOwner()
        await makeOwner(OTHER_ID, P1)
        await makeOwner(OTHER_ID, P2)

        await Promise.all([patchUser(undo), deleteUserAccount(OTHER_ID, OTHER_ID)])

        expect(await ownersOf(P1)).toHaveLength(1)
        expect(await ownersOf(P2)).toHaveLength(1)
      }
    })

    it('a promotion never lowers somebody who is being made an Owner', async () => {
      const { body } = await requestDuringChange(
        P2,
        (tx) =>
          tx.projectMember.updateMany({
            where: { userId: TARGET_ID, projectId: P2 },
            data: { roleId: roleId(P2, 'Owner') },
          }),
        () => patchUser({ isSystemAdmin: true }),
      )

      expect(body.membershipChanges.promoted).toEqual([])
      expect(await ownersOf(P2)).toEqual([{ userId: TARGET_ID }])
    })
  })
})
