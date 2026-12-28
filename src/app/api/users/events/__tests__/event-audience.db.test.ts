/**
 * Who receives what on the global event streams (real test database, the real
 * events routes, only the session is mocked).
 *
 * `/api/users/events` and `/api/projects/events` are open to every signed-in
 * user. Each test holds both streams open for six users, emits one event and
 * checks exactly which of them received it:
 *
 *   ADMIN     system admin, member of nothing
 *   ACTOR     owner of project A, the user who makes the changes
 *   MEMBER_A  member of project A
 *   MEMBER_B  member of project B only
 *   TARGET    the user a member event is about; member of nothing at the start
 *   OUTSIDER  member of nothing
 */

import { hash } from 'bcryptjs'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import type { MemberEventType, ProjectEventType, RoleEventType, UserEvent } from '@/lib/events'
import { projectEvents } from '@/lib/events'
import { ALL_PERMISSIONS } from '@/lib/permissions'

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }))

type Actor = { id: string; username: string; name: string; isSystemAdmin: boolean }

const session = vi.hoisted(() => ({ user: null as Actor | null }))

vi.mock('@/lib/auth-helpers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/auth-helpers')>()
  return {
    ...original,
    requireAuth: vi.fn(async () => {
      if (!session.user) throw new Error('Unauthorized')
      return { ...session.user, email: null, avatar: null, isActive: true }
    }),
  }
})

import * as memberItem from '@/app/api/projects/[projectId]/members/[memberId]/route'
import * as memberList from '@/app/api/projects/[projectId]/members/route'
import * as roleItem from '@/app/api/projects/[projectId]/roles/[roleId]/route'
import * as projectItem from '@/app/api/projects/[projectId]/route'
import { GET as projectsEventsGET } from '@/app/api/projects/events/route'
import { GET as usersEventsGET } from '@/app/api/users/events/route'

// The shared test database can be slow when other suites run next to this one
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

const actor = (name: string, isSystemAdmin = false): Actor => ({
  id: `evtaud-${name}`,
  username: `evtaud-${name}`,
  name,
  isSystemAdmin,
})

const ADMIN = actor('admin', true)
const ACTOR = actor('actor')
const MEMBER_A = actor('member-a')
const MEMBER_B = actor('member-b')
const TARGET = actor('target')
const OUTSIDER = actor('outsider')
const USERS = [ADMIN, ACTOR, MEMBER_A, MEMBER_B, TARGET, OUTSIDER]

const PASSWORD = 'Correct-Horse-1'

const A = {
  id: 'evtaud-a',
  key: 'EVTAUDA',
  ownerRole: 'evtaud-a-owner',
  memberRole: 'evtaud-a-member',
}
const B = {
  id: 'evtaud-b',
  key: 'EVTAUDB',
  ownerRole: 'evtaud-b-owner',
  memberRole: 'evtaud-b-member',
}

async function cleanup() {
  await db.project.deleteMany({ where: { id: { in: [A.id, B.id] } } })
  await db.user.deleteMany({ where: { id: { in: USERS.map((u) => u.id) } } })
}

async function seedProject(p: typeof A, members: Array<{ user: Actor; owner?: boolean }>) {
  await db.project.create({ data: { id: p.id, name: `Project ${p.key}`, key: p.key } })
  await db.role.createMany({
    data: [
      {
        id: p.ownerRole,
        name: 'Owner',
        projectId: p.id,
        isDefault: true,
        position: 0,
        permissions: [...ALL_PERMISSIONS],
      },
      { id: p.memberRole, name: 'Member', projectId: p.id, isDefault: true, position: 2 },
    ],
  })
  await db.projectMember.createMany({
    data: members.map(({ user, owner }) => ({
      id: `${p.id}-${user.id}`,
      userId: user.id,
      projectId: p.id,
      roleId: owner ? p.ownerRole : p.memberRole,
    })),
  })
}

let passwordHash: string

async function seed() {
  await cleanup()
  await db.user.createMany({
    data: USERS.map((u) => ({
      id: u.id,
      username: u.username,
      name: u.name,
      passwordHash,
      isSystemAdmin: u.isSystemAdmin,
    })),
  })
  await seedProject(A, [{ user: ACTOR, owner: true }, { user: MEMBER_A }])
  await seedProject(B, [{ user: MEMBER_B, owner: true }])
}

async function join(user: Actor, project: typeof A) {
  await db.projectMember.create({
    data: {
      id: `${project.id}-${user.id}`,
      userId: user.id,
      projectId: project.id,
      roleId: project.memberRole,
    },
  })
}

async function leave(user: Actor, project: typeof A) {
  await db.projectMember.delete({ where: { id: `${project.id}-${user.id}` } })
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

type Received = { type: string } & Record<string, unknown>

interface Watcher {
  user: Actor
  /** Everything received on both global streams, except `connected` */
  events: Received[]
  /** Number of the user's two streams the server has ended */
  ended: () => number
  abort: () => void
}

const watchers: Watcher[] = []

function readInto(response: Response, events: Received[], onEnd: () => void) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error(`no stream: ${response.status}`)
  const decoder = new TextDecoder()
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (const block of decoder.decode(value).split('\n\n')) {
          if (!block.startsWith('data: ')) continue
          const event = JSON.parse(block.slice(6)) as Received
          if (event.type !== 'connected') events.push(event)
        }
      }
    } catch {
      // The stream was aborted
    }
    onEnd()
  })()
}

/** Open both global streams for a user, as their browser tab does. */
async function watch(user: Actor): Promise<Watcher> {
  session.user = user
  const controller = new AbortController()
  const events: Received[] = []
  let ended = 0
  for (const GET of [usersEventsGET, projectsEventsGET]) {
    const response = await GET({ signal: controller.signal } as Request)
    expect(response.status).toBe(200)
    readInto(response, events, () => {
      ended++
    })
  }
  const watcher: Watcher = { user, events, ended: () => ended, abort: () => controller.abort() }
  watchers.push(watcher)
  return watcher
}

async function watchAll(): Promise<Record<string, Watcher>> {
  const all: Record<string, Watcher> = {}
  for (const user of USERS) all[user.name] = await watch(user)
  return all
}

/** Wait until everything emitted so far has reached the streams and been read. */
async function delivered() {
  await projectEvents.whenDelivered()
  await new Promise((resolve) => setTimeout(resolve, 20))
}

/** Names of the users who received at least one event of the given type. */
function recipients(type: string): string[] {
  return watchers.filter((w) => w.events.some((e) => e.type === type)).map((w) => w.user.name)
}

const names = (...users: Actor[]) => USERS.filter((u) => users.includes(u)).map((u) => u.name)
const EVERYONE = names(...USERS)

function asUser(user: Actor) {
  session.user = user
}

function jsonRequest(method: string, body?: unknown): Request {
  return new Request('http://localhost/test', {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) })

beforeAll(async () => {
  // Cost 4: fast, and the routes only compare against it
  passwordHash = await hash(PASSWORD, 4)
})

beforeEach(async () => {
  await seed()
})

afterEach(async () => {
  await projectEvents.whenDelivered()
  for (const watcher of watchers.splice(0)) watcher.abort()
  for (const user of USERS) projectEvents.closeUserStreams(user.id)
  session.user = null
})

afterAll(async () => {
  await cleanup()
})

// ---------------------------------------------------------------------------
// The matrix: one event, six open pairs of streams
// ---------------------------------------------------------------------------

describe('project events reach the members of that project and system admins', () => {
  it.each<ProjectEventType>(['project.created', 'project.updated'])('%s', async (type) => {
    await watchAll()

    projectEvents.emitProjectEvent({ type, projectId: A.id, userId: ACTOR.id, timestamp: 1 })
    await delivered()

    expect(recipients(type)).toEqual(names(ADMIN, ACTOR, MEMBER_A))
  })

  it('project.deleted reaches the former members named by the caller (the memberships are gone)', async () => {
    await watchAll()
    await db.project.delete({ where: { id: A.id } })

    projectEvents.emitProjectEvent(
      { type: 'project.deleted', projectId: A.id, userId: ACTOR.id, timestamp: 1 },
      { recipients: [ACTOR.id, MEMBER_A.id] },
    )
    await delivered()

    expect(recipients('project.deleted')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
  })

  it('an event about project B does not reach the members of project A', async () => {
    await watchAll()

    projectEvents.emitProjectEvent({
      type: 'project.updated',
      projectId: B.id,
      userId: MEMBER_B.id,
      timestamp: 1,
    })
    await delivered()

    expect(recipients('project.updated')).toEqual(names(ADMIN, MEMBER_B))
  })
})

describe('member events reach the members of that project, system admins and the affected user', () => {
  const memberEvent = (type: MemberEventType, extra: Record<string, unknown> = {}) => ({
    type,
    memberId: `${A.id}-${TARGET.id}`,
    targetUserId: TARGET.id,
    projectId: A.id,
    userId: ACTOR.id,
    timestamp: 1,
    changes: { roleId: A.memberRole, roleName: 'Member' },
    ...extra,
  })

  it.each<MemberEventType>(['member.added', 'member.role.updated', 'member.overrides.updated'])(
    '%s',
    async (type) => {
      await join(TARGET, A)
      await watchAll()

      projectEvents.emitMemberEvent(memberEvent(type))
      await delivered()

      expect(recipients(type)).toEqual(names(ADMIN, ACTOR, MEMBER_A, TARGET))
    },
  )

  it('member.removed still reaches the removed user, who is no longer a member', async () => {
    // TARGET has no membership row: this is the state after the removal
    await watchAll()

    projectEvents.emitMemberEvent(memberEvent('member.removed'))
    await delivered()

    expect(recipients('member.removed')).toEqual(names(ADMIN, ACTOR, MEMBER_A, TARGET))
  })

  it('member.removed for a deleted project reaches the user it is about', async () => {
    await join(TARGET, A)
    await watchAll()
    await db.project.delete({ where: { id: A.id } })

    projectEvents.emitMemberEvent(memberEvent('member.removed', { projectDeleted: true }))
    await delivered()

    // MEMBER_A is told about their own membership by their own event, not this one
    expect(recipients('member.removed')).toEqual(names(ADMIN, ACTOR, TARGET))
  })
})

describe('role events reach the members of that project and system admins', () => {
  it.each<RoleEventType>(['role.created', 'role.updated', 'role.deleted', 'role.reordered'])(
    '%s',
    async (type) => {
      await watchAll()

      projectEvents.emitRoleEvent({
        type,
        projectId: A.id,
        roleId: A.memberRole,
        userId: ACTOR.id,
        timestamp: 1,
      })
      await delivered()

      expect(recipients(type)).toEqual(names(ADMIN, ACTOR, MEMBER_A))
    },
  )
})

describe('user events reach the user, system admins and the users who share a project with them', () => {
  const userUpdated = (user: Actor, changes?: UserEvent['changes']): UserEvent => ({
    type: 'user.updated',
    userId: user.id,
    timestamp: 1,
    ...(changes && { changes }),
  })

  it.each<[string, UserEvent['changes'] | undefined]>([
    ['a new name', { name: 'Renamed' }],
    ['a new avatar', { avatar: '/uploads/avatars/x.webp' }],
    ['a new avatar colour', { avatarColor: '#112233' }],
    ['a promotion to system admin', { isSystemAdmin: true }],
    ['a change without details (email)', undefined],
  ])('%s', async (_label, changes) => {
    await watchAll()

    projectEvents.emitUserEvent(userUpdated(MEMBER_A, changes))
    await delivered()

    // ACTOR shares project A with MEMBER_A; MEMBER_B, TARGET and OUTSIDER share nothing
    expect(recipients('user.updated')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
  })

  it('a user in no project is only announced to themselves and system admins', async () => {
    await watchAll()

    projectEvents.emitUserEvent(userUpdated(OUTSIDER, { name: 'Renamed' }))
    await delivered()

    expect(recipients('user.updated')).toEqual(names(ADMIN, OUTSIDER))
  })

  it.each<[string, UserEvent['changes']]>([
    ['a sign-out notice', { sessionInvalidated: true }],
    ['an API key change', { mcpKeyUpdated: true }],
  ])('%s reaches only the user it is about', async (_label, changes) => {
    await watchAll()

    projectEvents.emitUserEvent(userUpdated(MEMBER_A, changes))
    await delivered()

    expect(recipients('user.updated')).toEqual(names(MEMBER_A))
  })

  it('a 2FA change reaches the user and system admins, not their teammates', async () => {
    await watchAll()

    projectEvents.emitUserEvent(userUpdated(MEMBER_A, { totpEnabled: true }))
    await delivered()

    expect(recipients('user.updated')).toEqual(names(ADMIN, MEMBER_A))
  })

  it('a disabled account: everyone entitled learns it, only the user gets the sign-out notice', async () => {
    const all = await watchAll()

    projectEvents.emitUserEvent(
      userUpdated(MEMBER_A, { isActive: false, sessionInvalidated: true, totpEnabled: false }),
    )
    await delivered()

    expect(recipients('user.updated')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
    expect(all[MEMBER_A.name].events[0].changes).toEqual({
      isActive: false,
      sessionInvalidated: true,
      totpEnabled: false,
    })
    expect(all[ADMIN.name].events[0].changes).toEqual({ isActive: false, totpEnabled: false })
    expect(all[ACTOR.name].events[0].changes).toEqual({ isActive: false })
    // ...and both of the disabled user's streams are ended
    expect(all[MEMBER_A.name].ended()).toBe(2)
    expect(all[ACTOR.name].ended()).toBe(0)
  })

  it('agent.updated reaches the owner, system admins and the owner’s teammates', async () => {
    await watchAll()

    projectEvents.emitAgentEvent({
      type: 'agent.updated',
      agentId: 'agent-1',
      userId: MEMBER_A.id,
      timestamp: 1,
      changes: { name: 'Renamed agent' },
    })
    await delivered()

    expect(recipients('agent.updated')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
  })
})

describe('instance-wide events', () => {
  it('settings.roles.updated reaches system admins only', async () => {
    await watchAll()

    projectEvents.emitSettingsEvent({
      type: 'settings.roles.updated',
      userId: ADMIN.id,
      timestamp: 1,
    })
    await delivered()

    expect(recipients('settings.roles.updated')).toEqual(names(ADMIN))
  })

  it('branding.updated reaches everyone', async () => {
    await watchAll()

    projectEvents.emitBrandingEvent({ type: 'branding.updated', userId: ADMIN.id, timestamp: 1 })
    await delivered()

    expect(recipients('branding.updated')).toEqual(EVERYONE)
  })

  it('database.projects.wiped reaches everyone and leaves the global streams open', async () => {
    const all = await watchAll()

    projectEvents.emitDatabaseEvent({
      type: 'database.projects.wiped',
      userId: ADMIN.id,
      timestamp: 1,
    })
    await delivered()

    expect(recipients('database.projects.wiped')).toEqual(EVERYONE)
    expect(Object.values(all).map((w) => w.ended())).toEqual([0, 0, 0, 0, 0, 0])
  })

  it('database.wiped reaches everyone, then ends the streams of the accounts it replaced', async () => {
    const all = await watchAll()

    projectEvents.emitDatabaseEvent({ type: 'database.wiped', userId: ADMIN.id, timestamp: 1 })
    projectEvents.emitBrandingEvent({ type: 'branding.updated', userId: ADMIN.id, timestamp: 2 })
    await delivered()

    expect(recipients('database.wiped')).toEqual(EVERYONE)
    // The admin who ran it keeps the streams of the tab that shows the result
    expect(recipients('branding.updated')).toEqual(names(ADMIN))
    expect(all[ADMIN.name].ended()).toBe(0)
    for (const user of [ACTOR, MEMBER_A, MEMBER_B, TARGET, OUTSIDER]) {
      expect(all[user.name].ended()).toBe(2)
      expect(projectEvents.getUserStreamCount(user.id)).toBe(0)
    }
  })
})

// ---------------------------------------------------------------------------
// Access changes take effect on streams that are already open
// ---------------------------------------------------------------------------

describe('a change of access applies to open streams at once', () => {
  const roleUpdated = () =>
    projectEvents.emitRoleEvent({
      type: 'role.updated',
      projectId: A.id,
      roleId: A.memberRole,
      userId: ACTOR.id,
      timestamp: 1,
    })
  const projectUpdated = () =>
    projectEvents.emitProjectEvent({
      type: 'project.updated',
      projectId: A.id,
      userId: ACTOR.id,
      timestamp: 1,
    })

  it('a user added to a project receives its events without reconnecting', async () => {
    const outsider = await watch(OUTSIDER)

    roleUpdated()
    projectUpdated()
    await delivered()
    expect(outsider.events).toEqual([])

    await join(OUTSIDER, A)
    roleUpdated()
    projectUpdated()
    await delivered()

    expect(outsider.events.map((e) => e.type)).toEqual(['role.updated', 'project.updated'])
    expect(outsider.ended()).toBe(0)
  })

  it('a removed member receives nothing more about the project', async () => {
    const member = await watch(MEMBER_A)

    projectUpdated()
    await delivered()
    expect(member.events.map((e) => e.type)).toEqual(['project.updated'])

    await leave(MEMBER_A, A)
    roleUpdated()
    projectUpdated()
    await delivered()

    expect(member.events.map((e) => e.type)).toEqual(['project.updated'])
  })

  it('a demoted system admin stops receiving, a promoted user starts', async () => {
    const admin = await watch(ADMIN)
    const outsider = await watch(OUTSIDER)

    await db.user.update({ where: { id: ADMIN.id }, data: { isSystemAdmin: false } })
    await db.user.update({ where: { id: OUTSIDER.id }, data: { isSystemAdmin: true } })
    projectUpdated()
    await delivered()

    expect(admin.events).toEqual([])
    expect(outsider.events.map((e) => e.type)).toEqual(['project.updated'])
  })

  it('a disabled account receives nothing, even if its stream were still open', async () => {
    const member = await watch(MEMBER_A)

    await db.user.update({ where: { id: MEMBER_A.id }, data: { isActive: false } })
    projectUpdated()
    await delivered()

    expect(member.events).toEqual([])
  })

  it('events arrive in the order they were emitted, whoever their audience is', async () => {
    const member = await watch(MEMBER_A)

    // All four travel on the user stream. Their audiences are found in
    // different ways: by a query (the role events), without one (branding goes
    // to everyone, a user's own event to that user).
    roleUpdated()
    projectEvents.emitBrandingEvent({ type: 'branding.updated', userId: ADMIN.id, timestamp: 1 })
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: MEMBER_A.id,
      timestamp: 1,
      changes: { name: 'Renamed' },
    })
    projectEvents.emitRoleEvent({
      type: 'role.reordered',
      projectId: A.id,
      roleId: '',
      userId: ACTOR.id,
      timestamp: 1,
    })
    await delivered()

    expect(member.events.map((e) => e.type)).toEqual([
      'role.updated',
      'branding.updated',
      'user.updated',
      'role.reordered',
    ])
  })
})

// ---------------------------------------------------------------------------
// Through the routes that make the changes
// ---------------------------------------------------------------------------

describe('the routes that change access', () => {
  it('adding a member tells the new member, who then receives the project’s events', async () => {
    const all = await watchAll()

    asUser(ACTOR)
    const response = await memberList.POST(
      jsonRequest('POST', { userId: OUTSIDER.id, roleId: A.memberRole }),
      params({ projectId: A.key }),
    )
    expect(response.status).toBe(200)
    await delivered()

    expect(recipients('member.added')).toEqual(names(ADMIN, ACTOR, MEMBER_A, OUTSIDER))
    expect(all[OUTSIDER.name].events[0]).toMatchObject({
      type: 'member.added',
      targetUserId: OUTSIDER.id,
      projectId: A.id,
    })

    asUser(ACTOR)
    const patched = await roleItem.PATCH(
      jsonRequest('PATCH', { permissions: ['tickets.create'] }),
      params({ projectId: A.key, roleId: A.memberRole }),
    )
    expect(patched.status).toBe(200)
    await delivered()

    expect(recipients('role.updated')).toEqual(names(ADMIN, ACTOR, MEMBER_A, OUTSIDER))
  })

  it('removing a member tells the removed member, who then receives nothing more', async () => {
    const all = await watchAll()

    asUser(ACTOR)
    const response = await memberItem.DELETE(
      jsonRequest('DELETE'),
      params({ projectId: A.key, memberId: `${A.id}-${MEMBER_A.id}` }),
    )
    expect(response.status).toBe(200)
    await delivered()

    expect(recipients('member.removed')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
    // The global streams stay open: this is how the tab learns it has to leave
    expect(all[MEMBER_A.name].ended()).toBe(0)

    asUser(ACTOR)
    const patched = await projectItem.PATCH(
      jsonRequest('PATCH', { name: 'Renamed' }),
      params({ projectId: A.key }),
    )
    expect(patched.status).toBe(200)
    await delivered()

    expect(recipients('project.updated')).toEqual(names(ADMIN, ACTOR))
  })

  it('deleting a project tells its members, and nobody else, that it is gone', async () => {
    const all = await watchAll()

    asUser(ACTOR)
    const response = await projectItem.DELETE(
      jsonRequest('DELETE', { confirmPassword: PASSWORD }),
      params({ projectId: A.key }),
    )
    expect(response.status).toBe(200)
    await delivered()

    expect(recipients('project.deleted')).toEqual(names(ADMIN, ACTOR, MEMBER_A))
    // Each member also gets the notice about their own membership, flagged as
    // a deletion (their tab leaves the project without "you were removed")
    const own = all[MEMBER_A.name].events.filter((e) => e.type === 'member.removed')
    expect(own).toHaveLength(1)
    expect(own[0]).toMatchObject({ targetUserId: MEMBER_A.id, projectDeleted: true })
    expect(all[MEMBER_B.name].events).toEqual([])
    expect(all[TARGET.name].events).toEqual([])
    expect(all[OUTSIDER.name].events).toEqual([])
  })
})
