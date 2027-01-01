/**
 * Integration tests for the real-time event that PATCH
 * /api/projects/[projectId]/members/[memberId] sends when a member's permission
 * overrides change (real test database, auth mocked).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { type MemberEvent, projectEvents } from '@/lib/events'

const PROJECT_ID = 'member-overrides-events-project'
const PROJECT_KEY = 'MOVR'
const ACTOR_ID = 'member-overrides-events-actor'
const TARGET_ID = 'member-overrides-events-target'
const MEMBER_ID = 'member-overrides-events-member'
const ROLE_ID = 'member-overrides-events-role'
const OTHER_ROLE_ID = 'member-overrides-events-role-2'
const TAB_ID = 'admin-tab-1'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn().mockResolvedValue({ id: 'member-overrides-events-actor' }),
  requireProjectByKey: vi.fn().mockResolvedValue('member-overrides-events-project'),
  requireMembership: vi.fn().mockResolvedValue(true),
  requirePermission: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/permissions/check', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/permissions/check')>()),
  canManageMember: vi.fn().mockResolvedValue(true),
  canAssignRole: vi.fn().mockResolvedValue(true),
}))

import { PATCH } from '../route'

async function patchMember(body: Record<string, unknown>) {
  const response = await PATCH(
    new Request('http://localhost/api', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Tab-Id': TAB_ID },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: PROJECT_KEY, memberId: MEMBER_ID }) },
  )
  return { status: response.status, body: await response.json() }
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: PROJECT_ID } })
  await db.user.deleteMany({ where: { id: { in: [ACTOR_ID, TARGET_ID] } } })
}

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

describe('PATCH /api/projects/[projectId]/members/[memberId]: real-time events', () => {
  let received: MemberEvent[]
  let unsubscribe: () => void

  beforeEach(async () => {
    await cleanup()
    await db.user.createMany({
      data: [
        // A system admin: not bound by rank (see members-admin-bounds.db.test.ts)
        {
          id: ACTOR_ID,
          username: ACTOR_ID,
          name: 'Actor',
          passwordHash: 'x',
          isSystemAdmin: true,
        },
        { id: TARGET_ID, username: TARGET_ID, name: 'Target', passwordHash: 'x' },
      ],
    })
    await db.project.create({ data: { id: PROJECT_ID, name: 'Overrides', key: PROJECT_KEY } })
    await db.role.createMany({
      data: [
        { id: ROLE_ID, name: 'Member', projectId: PROJECT_ID, isDefault: true, position: 2 },
        { id: OTHER_ROLE_ID, name: 'Viewer', projectId: PROJECT_ID, isDefault: true, position: 3 },
      ],
    })
    await db.projectMember.create({
      data: { id: MEMBER_ID, userId: TARGET_ID, projectId: PROJECT_ID, roleId: ROLE_ID },
    })
    received = []
    unsubscribe = projectEvents.subscribeToMembers((event) => received.push(event))
  })

  afterEach(async () => {
    unsubscribe()
    await cleanup()
  })

  it('granting an override tells the member (member.overrides.updated)', async () => {
    const { status, body } = await patchMember({ overrides: ['labels.manage'] })

    expect(status).toBe(200)
    expect(body.overrides).toEqual(['labels.manage'])
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      type: 'member.overrides.updated',
      memberId: MEMBER_ID,
      targetUserId: TARGET_ID,
      projectId: PROJECT_ID,
      userId: ACTOR_ID,
      tabId: TAB_ID,
    })
  })

  it('clearing the overrides tells the member too', async () => {
    await db.projectMember.update({
      where: { id: MEMBER_ID },
      data: { overrides: ['labels.manage'] },
    })

    const { status } = await patchMember({ overrides: null })

    expect(status).toBe(200)
    expect(received.map((event) => event.type)).toEqual(['member.overrides.updated'])
  })

  it('sends nothing when the overrides are saved unchanged', async () => {
    await db.projectMember.update({
      where: { id: MEMBER_ID },
      data: { overrides: ['labels.manage', 'sprints.manage'] },
    })

    const { status } = await patchMember({ overrides: ['sprints.manage', 'labels.manage'] })

    expect(status).toBe(200)
    expect(received).toEqual([])
  })

  it('a role change alone still sends only member.role.updated', async () => {
    const { status } = await patchMember({ roleId: OTHER_ROLE_ID })

    expect(status).toBe(200)
    expect(received.map((event) => event.type)).toEqual(['member.role.updated'])
  })

  it('a role change together with new overrides sends both events', async () => {
    const { status } = await patchMember({ roleId: OTHER_ROLE_ID, overrides: ['labels.manage'] })

    expect(status).toBe(200)
    expect(received.map((event) => event.type).sort()).toEqual([
      'member.overrides.updated',
      'member.role.updated',
    ])
  })
})
