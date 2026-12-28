/**
 * The SSE routes check access once, when the stream is opened. These tests hold
 * a stream open, take the access away and check that nothing more arrives.
 *
 * Who receives which event on the two global streams is decided per event from
 * the database: that matrix is in
 * `src/app/api/users/events/__tests__/event-audience.db.test.ts`. Here the
 * lookup is replaced by the lists in `audience`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GET as projectEventsGET } from '@/app/api/projects/[projectId]/events/route'
import { GET as projectsEventsGET } from '@/app/api/projects/events/route'
import { GET as usersEventsGET } from '@/app/api/users/events/route'
import { ForbiddenError, UnauthorizedError } from '@/lib/api-errors'
import { requireAuth, requireMembership, requireProjectByKey } from '@/lib/auth-helpers'
import { projectEvents } from '@/lib/events'

vi.mock('@/lib/auth-helpers', () => ({
  requireAuth: vi.fn(),
  requireProjectByKey: vi.fn(),
  requireMembership: vi.fn(),
}))

/** What the database would say; `fail` makes the lookup itself fail. */
const audience = vi.hoisted(() => ({
  projectMembers: [] as string[],
  admins: [] as string[],
  teammates: [] as string[],
  fail: false,
}))

vi.mock('@/lib/event-audience', () => {
  const pick = (candidates: readonly string[], allowed: string[]) => {
    if (audience.fail) throw new Error('database unavailable')
    return candidates.filter((id) => allowed.includes(id))
  }
  return {
    resolveProjectAudience: vi.fn(async (_projectId: string, candidates: readonly string[]) =>
      pick(candidates, [...audience.projectMembers, ...audience.admins]),
    ),
    resolveUserAudience: vi.fn(async (_userId: string, candidates: readonly string[]) => ({
      admins: pick(candidates, audience.admins),
      teammates: pick(candidates, audience.teammates),
    })),
    resolveSystemAdmins: vi.fn(async (candidates: readonly string[]) =>
      pick(candidates, audience.admins),
    ),
  }
})

const ME = 'sse-user-me'
const OTHER = 'sse-user-other'
const P = 'sse-project-1'

interface OpenedStream {
  status: number
  /** Parsed `data:` payloads received so far */
  events: Array<{ type: string } & Record<string, unknown>>
  /** True once the server has ended the response */
  ended: () => boolean
  /** Let pending stream chunks be read */
  settle: () => Promise<void>
  /** Simulate the client going away */
  abort: () => void
}

const opened: OpenedStream[] = []

async function read(response: Response, abort: () => void): Promise<OpenedStream> {
  const events: OpenedStream['events'] = []
  let ended = false
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  if (reader) {
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          for (const block of decoder.decode(value).split('\n\n')) {
            if (block.startsWith('data: ')) events.push(JSON.parse(block.slice(6)))
          }
        }
      } catch {
        // The stream was aborted
      }
      ended = true
    })()
  }
  const stream: OpenedStream = {
    status: response.status,
    events,
    ended: () => ended,
    settle: async () => {
      await projectEvents.whenDelivered()
      await new Promise((resolve) => setTimeout(resolve, 10))
    },
    abort,
  }
  opened.push(stream)
  await stream.settle()
  return stream
}

function request() {
  const controller = new AbortController()
  // The routes only use the request's abort signal
  return { request: { signal: controller.signal } as Request, abort: () => controller.abort() }
}

async function openProjectStream(userId = ME, projectId = P) {
  vi.mocked(requireAuth).mockResolvedValue({ id: userId } as never)
  vi.mocked(requireProjectByKey).mockResolvedValue(projectId)
  const { request: req, abort } = request()
  const response = await projectEventsGET(req, { params: Promise.resolve({ projectId }) })
  return read(response, abort)
}

async function openUserStream(userId = ME) {
  vi.mocked(requireAuth).mockResolvedValue({ id: userId } as never)
  const { request: req, abort } = request()
  return read(await usersEventsGET(req), abort)
}

async function openProjectListStream(userId = ME) {
  vi.mocked(requireAuth).mockResolvedValue({ id: userId } as never)
  const { request: req, abort } = request()
  return read(await projectsEventsGET(req), abort)
}

const ticketEvent = (projectId = P) => ({
  type: 'ticket.created' as const,
  projectId,
  ticketId: 't1',
  userId: 'admin',
  timestamp: 1,
})

const removed = (targetUserId: string, projectId = P) => ({
  type: 'member.removed' as const,
  memberId: 'm1',
  targetUserId,
  projectId,
  userId: 'admin',
  timestamp: 1,
})

const userUpdated = (userId: string, changes: Record<string, unknown>) => ({
  type: 'user.updated' as const,
  userId,
  timestamp: 1,
  changes,
})

const types = (stream: OpenedStream) => stream.events.map((e) => e.type)

beforeEach(() => {
  vi.mocked(requireMembership).mockResolvedValue(true)
  Object.assign(audience, { projectMembers: [], admins: [], teammates: [], fail: false })
})

afterEach(async () => {
  await projectEvents.whenDelivered()
  for (const stream of opened.splice(0)) stream.abort()
  projectEvents.closeUserStreams(ME)
  projectEvents.closeUserStreams(OTHER)
})

describe('GET /api/projects/[projectId]/events', () => {
  it('streams project events to a member', async () => {
    const stream = await openProjectStream()
    expect(stream.status).toBe(200)

    projectEvents.emitTicketEvent(ticketEvent())
    await stream.settle()

    expect(types(stream)).toEqual(['connected', 'ticket.created'])
    expect(stream.ended()).toBe(false)
  })

  it('ends the stream of a member who is removed, and delivers nothing after that', async () => {
    const mine = await openProjectStream(ME)
    const theirs = await openProjectStream(OTHER)

    projectEvents.emitMemberEvent(removed(ME))
    projectEvents.emitTicketEvent(ticketEvent())
    await mine.settle()

    expect(types(mine)).toEqual(['connected'])
    expect(mine.ended()).toBe(true)
    // The members who are still in the project keep receiving
    expect(types(theirs)).toEqual(['connected', 'ticket.created'])
    expect(theirs.ended()).toBe(false)
  })

  it('keeps the stream when the user is removed from a different project', async () => {
    const stream = await openProjectStream(ME)

    projectEvents.emitMemberEvent(removed(ME, 'some-other-project'))
    projectEvents.emitTicketEvent(ticketEvent())
    await stream.settle()

    expect(types(stream)).toEqual(['connected', 'ticket.created'])
  })

  it.each([
    ['disabled', { isActive: false }],
    ['signed out everywhere (password change, deletion)', { sessionInvalidated: true }],
  ])('ends the stream of a user who is %s', async (_label, changes) => {
    const stream = await openProjectStream(ME)

    projectEvents.emitUserEvent(userUpdated(ME, changes))
    projectEvents.emitTicketEvent(ticketEvent())
    await stream.settle()

    expect(types(stream)).toEqual(['connected'])
    expect(stream.ended()).toBe(true)
  })

  it('releases the subscription and the connection slot when access is revoked', async () => {
    const before = projectEvents.getProjectListenerCount(P)
    await openProjectStream(ME)
    expect(projectEvents.getProjectListenerCount(P)).toBe(before + 1)

    projectEvents.emitMemberEvent(removed(ME))

    expect(projectEvents.getProjectListenerCount(P)).toBe(before)
    expect(projectEvents.getUserStreamCount(ME)).toBe(0)
    // The per-user limit is 10 connections: all of them must be free again
    for (let i = 0; i < 10; i++) {
      expect(projectEvents.canUserConnect(ME)).toBe(true)
      const stream = await openProjectStream(ME)
      expect(stream.status).toBe(200)
    }
    expect(projectEvents.canUserConnect(ME)).toBe(false)
  })

  it('releases everything once when the client disconnects after a revocation', async () => {
    const stream = await openProjectStream(ME)
    projectEvents.emitMemberEvent(removed(ME))

    stream.abort()

    // A second cleanup would push the connection count below what is open
    const second = await openProjectStream(ME)
    second.abort()
    expect(projectEvents.getUserStreamCount(ME)).toBe(0)
    expect(projectEvents.getProjectListenerCount(P)).toBe(0)
  })

  it('refuses a user who is not a member', async () => {
    vi.mocked(requireMembership).mockRejectedValue(new Error('Forbidden: Not a project member'))

    const stream = await openProjectStream(ME)

    expect(stream.status).toBe(403)
    expect(projectEvents.getUserStreamCount(ME)).toBe(0)
  })
})

describe('GET /api/users/events', () => {
  it('delivers the sign-out notice, then ends the stream of the user it is about', async () => {
    const mine = await openUserStream(ME)
    const theirs = await openUserStream(OTHER)

    audience.teammates = [ME, OTHER]

    projectEvents.emitUserEvent(userUpdated(ME, { sessionInvalidated: true }))
    projectEvents.emitUserEvent(userUpdated(OTHER, { name: 'Later' }))
    await mine.settle()

    expect(types(mine)).toEqual(['connected', 'user.updated'])
    expect(mine.events[1]).toMatchObject({ userId: ME, changes: { sessionInvalidated: true } })
    expect(mine.ended()).toBe(true)
    // The notice is for the user it is about; their teammate only sees their own rename
    expect(types(theirs)).toEqual(['connected', 'user.updated'])
    expect(theirs.events[1]).toMatchObject({ userId: OTHER, changes: { name: 'Later' } })
    expect(theirs.ended()).toBe(false)
  })

  it('tells teammates that an account was disabled, without the sign-out notice', async () => {
    const theirs = await openUserStream(OTHER)
    audience.teammates = [OTHER]

    projectEvents.emitUserEvent(userUpdated(ME, { isActive: false, sessionInvalidated: true }))
    await theirs.settle()

    expect(theirs.events[1]).toEqual({
      type: 'user.updated',
      userId: ME,
      timestamp: 1,
      changes: { isActive: false },
    })
  })

  it('delivers nothing to users the audience lookup does not name', async () => {
    const mine = await openUserStream(ME)

    projectEvents.emitUserEvent(userUpdated(OTHER, { name: 'Somebody else' }))
    projectEvents.emitMemberEvent({ ...removed(OTHER), userId: OTHER })
    projectEvents.emitRoleEvent({
      type: 'role.updated',
      projectId: P,
      roleId: 'r1',
      userId: 'admin',
      timestamp: 1,
    })
    projectEvents.emitSettingsEvent({
      type: 'settings.roles.updated',
      userId: 'admin',
      timestamp: 1,
    })
    await mine.settle()

    expect(types(mine)).toEqual(['connected'])
  })

  it('delivers only to the users an event names when the audience cannot be looked up', async () => {
    const mine = await openUserStream(ME)
    const theirs = await openUserStream(OTHER)
    audience.projectMembers = [ME, OTHER]
    audience.fail = true
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

    // OTHER is the affected user (named by the event); ME is only a member
    projectEvents.emitMemberEvent(removed(OTHER))
    await mine.settle()

    expect(types(theirs)).toEqual(['connected', 'member.removed'])
    expect(types(mine)).toEqual(['connected'])
    expect(logged).toHaveBeenCalledWith(
      'Failed to deliver a real-time event:',
      expect.objectContaining({ message: 'database unavailable' }),
    )
    logged.mockRestore()

    // The next event is delivered normally
    audience.fail = false
    projectEvents.emitMemberEvent(removed(OTHER))
    await mine.settle()
    expect(types(mine)).toEqual(['connected', 'member.removed'])
  })

  it('stays open for a user who was only removed from a project', async () => {
    const stream = await openUserStream(ME)

    projectEvents.emitMemberEvent(removed(ME))
    await stream.settle()

    // This is how their tab learns about the removal
    expect(types(stream)).toEqual(['connected', 'member.removed'])
    expect(stream.ended()).toBe(false)
  })

  it('carries role events, so a tab on any page can refetch its own permissions', async () => {
    const stream = await openUserStream(ME)
    audience.projectMembers = [ME]

    projectEvents.emitRoleEvent({
      type: 'role.updated',
      projectId: P,
      roleId: 'r1',
      userId: 'admin',
      timestamp: 1,
    })
    await stream.settle()

    expect(types(stream)).toEqual(['connected', 'role.updated'])
  })

  it('unsubscribes from every channel when the client disconnects', async () => {
    const before = projectEvents.getStreamSubscriberCount('users')
    const stream = await openUserStream(ME)
    expect(projectEvents.getStreamSubscriberCount('users')).toBe(before + 1)
    expect(projectEvents.getStreamSubscriberCount('roles')).toBe(before + 1)

    stream.abort()

    expect(projectEvents.getStreamSubscriberCount('users')).toBe(before)
    expect(projectEvents.getStreamSubscriberCount('roles')).toBe(before)
    expect(projectEvents.getUserStreamCount(ME)).toBe(0)
  })

  it.each([
    ['no session', new UnauthorizedError(), 401, 'Unauthorized'],
    ['a disabled account', new ForbiddenError('Account disabled'), 403, 'Account disabled'],
  ])('answers %s with its own status, not 500', async (_label, error, status, message) => {
    vi.mocked(requireAuth).mockRejectedValue(error)
    const { request: req } = request()

    const response = await usersEventsGET(req)

    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: message })
  })
})

describe('GET /api/projects/events', () => {
  it.each([
    ['no session', new UnauthorizedError(), 401, 'Unauthorized'],
    ['a disabled account', new ForbiddenError('Account disabled'), 403, 'Account disabled'],
  ])('answers %s with its own status, not 500', async (_label, error, status, message) => {
    vi.mocked(requireAuth).mockRejectedValue(error)
    const { request: req } = request()

    const response = await projectsEventsGET(req)

    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: message })
  })

  it('a wiped database ends every stream, once it has carried the notice', async () => {
    // The wipe (and an import) deletes or replaces every account
    const list = await openProjectListStream(ME)
    const user = await openUserStream(ME)
    const project = await openProjectStream(ME)

    projectEvents.emitDatabaseEvent({ type: 'database.wiped', userId: 'admin', timestamp: 1 })
    projectEvents.emitTicketEvent(ticketEvent())
    projectEvents.emitBrandingEvent({ type: 'branding.updated', userId: 'admin', timestamp: 2 })
    await list.settle()

    expect(types(list)).toEqual(['connected', 'database.wiped'])
    expect(types(user)).toEqual(['connected'])
    expect(types(project)).toEqual(['connected'])
    expect([list.ended(), user.ended(), project.ended()]).toEqual([true, true, true])
    expect(projectEvents.getUserStreamCount(ME)).toBe(0)
  })

  it('the admin who wiped the database keeps the streams of the tab that shows the result', async () => {
    const list = await openProjectListStream(ME)
    const user = await openUserStream(ME)
    const project = await openProjectStream(ME)

    projectEvents.emitDatabaseEvent({ type: 'database.wiped', userId: ME, timestamp: 1 })
    await list.settle()

    expect(types(list)).toEqual(['connected', 'database.wiped'])
    expect([list.ended(), user.ended()]).toEqual([false, false])
    // No project is left to stream
    expect(project.ended()).toBe(true)
  })

  it('wiping all projects ends the per-project streams and keeps the others', async () => {
    const list = await openProjectListStream(ME)
    const user = await openUserStream(ME)
    const project = await openProjectStream(ME)
    const theirs = await openProjectStream(OTHER, 'another-project')

    projectEvents.emitDatabaseEvent({
      type: 'database.projects.wiped',
      userId: 'admin',
      timestamp: 1,
    })
    projectEvents.emitTicketEvent(ticketEvent())
    await list.settle()

    expect(types(list)).toEqual(['connected', 'database.projects.wiped'])
    expect([list.ended(), user.ended()]).toEqual([false, false])
    expect(types(project)).toEqual(['connected'])
    expect([project.ended(), theirs.ended()]).toEqual([true, true])
  })

  it('ends the stream of a user whose account is disabled', async () => {
    const stream = await openProjectListStream(ME)

    projectEvents.emitUserEvent(userUpdated(ME, { isActive: false }))
    projectEvents.emitProjectEvent({
      type: 'project.created',
      projectId: P,
      userId: 'admin',
      timestamp: 1,
    })
    await stream.settle()

    expect(types(stream)).toEqual(['connected'])
    expect(stream.ended()).toBe(true)
  })
})
