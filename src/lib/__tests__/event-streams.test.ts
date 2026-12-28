/**
 * Tests for closing a user's open event streams when their access is revoked.
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveProjectAudience } from '@/lib/event-audience'
import { projectEvents, type RoleEvent } from '@/lib/events'

// Who may receive an event is looked up in the database (event-audience.ts);
// here nobody is found unless a test says so.
vi.mock('@/lib/event-audience', () => ({
  resolveProjectAudience: vi.fn(async () => []),
  resolveUserAudience: vi.fn(async () => ({ admins: [], teammates: [] })),
  resolveSystemAdmins: vi.fn(async () => []),
}))

const USER = 'streams-user'
const OTHER = 'streams-other'
const P1 = 'streams-p1'
const P2 = 'streams-p2'

/** Register a fake open stream; returns its close spy. */
function open(userId: string, projectId?: string) {
  const close = vi.fn()
  const unregister = projectEvents.registerStream({ userId, projectId, close })
  cleanups.push(unregister)
  return close
}

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

describe('event stream registry', () => {
  it("closes every stream of a user with scope 'all', and nobody else's", () => {
    const userStream = open(USER)
    const projectStream = open(USER, P1)
    const otherUser = open(OTHER, P1)

    expect(projectEvents.closeUserStreams(USER)).toBe(2)

    expect(userStream).toHaveBeenCalledTimes(1)
    expect(projectStream).toHaveBeenCalledTimes(1)
    expect(otherUser).not.toHaveBeenCalled()
    expect(projectEvents.getUserStreamCount(USER)).toBe(0)
    expect(projectEvents.getUserStreamCount(OTHER)).toBe(1)
  })

  it('closes only the streams of one project with a project scope', () => {
    const userStream = open(USER)
    const p1 = open(USER, P1)
    const p2 = open(USER, P2)

    expect(projectEvents.closeUserStreams(USER, { projectId: P1 })).toBe(1)

    expect(p1).toHaveBeenCalledTimes(1)
    expect(p2).not.toHaveBeenCalled()
    expect(userStream).not.toHaveBeenCalled()
  })

  it("closes every per-project stream with scope 'projects'", () => {
    const userStream = open(USER)
    const p1 = open(USER, P1)
    const p2 = open(USER, P2)

    expect(projectEvents.closeUserStreams(USER, 'projects')).toBe(2)

    expect(p1).toHaveBeenCalledTimes(1)
    expect(p2).toHaveBeenCalledTimes(1)
    expect(userStream).not.toHaveBeenCalled()
  })

  it('does not close a stream twice, and forgets unregistered streams', () => {
    const close = vi.fn()
    const unregister = projectEvents.registerStream({ userId: USER, close })
    projectEvents.closeUserStreams(USER)
    projectEvents.closeUserStreams(USER)
    expect(close).toHaveBeenCalledTimes(1)

    const gone = vi.fn()
    projectEvents.registerStream({ userId: USER, close: gone })()
    projectEvents.closeUserStreams(USER)
    expect(gone).not.toHaveBeenCalled()
    unregister()
  })

  it('keeps closing the rest when one stream throws', () => {
    projectEvents.registerStream({
      userId: USER,
      close: () => {
        throw new Error('already closed')
      },
    })
    const second = open(USER)

    expect(() => projectEvents.closeUserStreams(USER)).not.toThrow()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe('events that revoke access close the streams opened under it', () => {
  const memberEvent = (type: 'member.added' | 'member.removed' | 'member.role.updated') => ({
    type,
    memberId: 'm1',
    targetUserId: USER,
    projectId: P1,
    userId: 'admin',
    timestamp: 1,
  })

  it("member.removed closes the removed user's streams for that project only", () => {
    const userStream = open(USER)
    const p1 = open(USER, P1)
    const p2 = open(USER, P2)
    const otherMember = open(OTHER, P1)

    projectEvents.emitMemberEvent(memberEvent('member.removed'))

    expect(p1).toHaveBeenCalledTimes(1)
    expect(p2).not.toHaveBeenCalled()
    expect(otherMember).not.toHaveBeenCalled()
    // Their user stream stays: they are still signed in, and it is how their
    // tab learns about the removal
    expect(userStream).not.toHaveBeenCalled()
  })

  it.each(['member.added', 'member.role.updated'] as const)('%s closes nothing', (type) => {
    const p1 = open(USER, P1)

    projectEvents.emitMemberEvent(memberEvent(type))

    expect(p1).not.toHaveBeenCalled()
  })

  it.each([
    ['a session invalidation', { sessionInvalidated: true }],
    ['a disabled account', { isActive: false }],
  ])('%s closes every stream of that user', (_label, changes) => {
    const userStream = open(USER)
    const p1 = open(USER, P1)
    const other = open(OTHER)

    projectEvents.emitUserEvent({ type: 'user.updated', userId: USER, timestamp: 1, changes })

    expect(userStream).toHaveBeenCalledTimes(1)
    expect(p1).toHaveBeenCalledTimes(1)
    expect(other).not.toHaveBeenCalled()
  })

  it('delivers the sign-out notice before closing the stream it travels on', () => {
    const order: string[] = []
    const unsubscribe = projectEvents.subscribeToUsers(() => order.push('delivered'))
    projectEvents.registerStream({ userId: USER, close: () => order.push('closed') })

    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: USER,
      timestamp: 1,
      changes: { sessionInvalidated: true },
    })

    expect(order).toEqual(['delivered', 'closed'])
    unsubscribe()
  })

  it('losing system admin re-checks project access (project streams close, user stream stays)', () => {
    const userStream = open(USER)
    const p1 = open(USER, P1)

    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: USER,
      timestamp: 1,
      changes: { isSystemAdmin: false },
    })

    expect(p1).toHaveBeenCalledTimes(1)
    expect(userStream).not.toHaveBeenCalled()
  })

  it.each([
    ['a profile change', { name: 'New name' }],
    ['a re-enabled account', { isActive: true }],
    ['a promotion to system admin', { isSystemAdmin: true }],
  ])('%s closes nothing', (_label, changes) => {
    const userStream = open(USER)
    const p1 = open(USER, P1)

    projectEvents.emitUserEvent({ type: 'user.updated', userId: USER, timestamp: 1, changes })

    expect(userStream).not.toHaveBeenCalled()
    expect(p1).not.toHaveBeenCalled()
  })
})

describe('role events', () => {
  it('reach the project subscribers and the global role subscribers', () => {
    // What a role grants decides what its members may do, on whatever page
    // their tab is: the user stream carries role events to every tab.
    const projectSubscriber = vi.fn()
    const globalSubscriber = vi.fn()
    const unsubscribeProject = projectEvents.subscribeToProject(P1, projectSubscriber)
    const unsubscribeGlobal = projectEvents.subscribeToRoles(globalSubscriber)

    const event: RoleEvent = {
      type: 'role.updated',
      projectId: P1,
      roleId: 'r1',
      userId: 'admin',
      timestamp: 1,
    }
    projectEvents.emitRoleEvent(event)

    expect(projectSubscriber).toHaveBeenCalledWith(event)
    expect(globalSubscriber).toHaveBeenCalledWith(event)

    unsubscribeProject()
    unsubscribeGlobal()
    projectEvents.emitRoleEvent(event)
    expect(globalSubscriber).toHaveBeenCalledTimes(1)
  })
})

describe('global event streams', () => {
  const roleUpdated: RoleEvent = {
    type: 'role.updated',
    projectId: P1,
    roleId: 'r1',
    userId: 'admin',
    timestamp: 1,
  }

  it('delivers in emit order, even while an earlier audience lookup is pending', async () => {
    let answer: (userIds: string[]) => void = () => {}
    vi.mocked(resolveProjectAudience).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    const received: string[] = []
    const unsubscribe = projectEvents.subscribeUserStream(
      USER,
      ['roles', 'branding', 'users'],
      (event) => received.push((event as { type: string }).type),
    )
    cleanups.push(unsubscribe)
    const userStream = open(USER)
    const projectStream = open(USER, P1)

    projectEvents.emitRoleEvent(roleUpdated) // waits for the lookup
    projectEvents.emitBrandingEvent({ type: 'branding.updated', userId: 'admin', timestamp: 2 })
    projectEvents.emitUserEvent({
      type: 'user.updated',
      userId: USER,
      timestamp: 3,
      changes: { sessionInvalidated: true },
    })

    // Nothing overtakes the role event...
    expect(received).toEqual([])
    // ...but taking project access away does not wait for anything
    expect(projectStream).toHaveBeenCalledTimes(1)
    expect(userStream).not.toHaveBeenCalled()

    answer([USER])
    await projectEvents.whenDelivered()

    expect(received).toEqual(['role.updated', 'branding.updated', 'user.updated'])
    // The stream that carried the sign-out notice ends after it
    expect(userStream).toHaveBeenCalledTimes(1)
  })

  it('asks about the users with a stream open, once per event, and not about the ones it names', async () => {
    vi.mocked(resolveProjectAudience).mockClear()
    for (const userId of [USER, USER, OTHER, 'admin']) {
      cleanups.push(projectEvents.subscribeUserStream(userId, ['roles'], () => {}))
    }
    // Not subscribed to role events: not asked about
    cleanups.push(projectEvents.subscribeUserStream('elsewhere', ['projects'], () => {}))

    projectEvents.emitRoleEvent(roleUpdated)
    await projectEvents.whenDelivered()

    expect(resolveProjectAudience).toHaveBeenCalledTimes(1)
    expect(resolveProjectAudience).toHaveBeenCalledWith(P1, [USER, OTHER])
  })

  it('makes no lookup when nobody else is listening', async () => {
    vi.mocked(resolveProjectAudience).mockClear()

    projectEvents.emitRoleEvent(roleUpdated)
    await projectEvents.whenDelivered()

    expect(resolveProjectAudience).not.toHaveBeenCalled()
  })

  it('no route connects a client to the unfiltered observer channels', () => {
    // subscribeToUsers() and friends pass on every event of every project and
    // user. A route must subscribe a stream with subscribeUserStream(), which
    // delivers per user.
    const UNFILTERED = /\.subscribeTo(Projects|Users|Members|Roles|Settings|Branding|Database)\s*\(/
    const apiDir = path.resolve(__dirname, '../../app/api')
    const offenders: string[] = []
    const scan = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') scan(file)
        } else if (entry.name === 'route.ts' && UNFILTERED.test(readFileSync(file, 'utf8'))) {
          offenders.push(path.relative(apiDir, file))
        }
      }
    }
    scan(apiDir)

    expect(offenders).toEqual([])
  })
})
