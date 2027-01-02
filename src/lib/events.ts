import { EventEmitter } from 'node:events'
import {
  resolveProjectAudience,
  resolveSystemAdmins,
  resolveUserAudience,
} from '@/lib/event-audience'
import { loggableError } from '@/lib/loggable-error'

// Connection limit constants
const MAX_CONNECTIONS_PER_USER = 10
const MAX_CONNECTIONS_PER_PROJECT = 100

/**
 * Event types for ticket operations
 */
export type TicketEventType =
  'ticket.created' | 'ticket.updated' | 'ticket.deleted' | 'ticket.moved' | 'ticket.sprint_changed'

/**
 * Event types for project operations
 */
export type ProjectEventType = 'project.created' | 'project.updated' | 'project.deleted'

/**
 * Event types for label operations
 */
export type LabelEventType = 'label.created' | 'label.updated' | 'label.deleted'

/**
 * Event types for role operations
 */
export type RoleEventType = 'role.created' | 'role.updated' | 'role.deleted' | 'role.reordered'

/**
 * Event types for sprint operations
 */
export type SprintEventType =
  | 'sprint.created'
  | 'sprint.updated'
  | 'sprint.deleted'
  | 'sprint.started'
  | 'sprint.completed'
  | 'sprint.reopened'

/**
 * Event types for board column operations
 */
export type ColumnEventType =
  'column.created' | 'column.updated' | 'column.deleted' | 'column.reordered'

/**
 * Event types for user profile operations
 */
export type UserEventType = 'user.updated'

/**
 * Event types for agent operations
 */
export type AgentEventType = 'agent.updated'

/**
 * Event types for branding operations
 */
export type BrandingEventType = 'branding.updated'

/**
 * Event types for settings operations
 */
export type SettingsEventType = 'settings.roles.updated'

/**
 * Event types for member operations
 */
export type MemberEventType =
  'member.added' | 'member.removed' | 'member.role.updated' | 'member.overrides.updated'

/**
 * Event types for database operations
 */
export type DatabaseEventType = 'database.projects.wiped' | 'database.wiped'

/**
 * Payload for ticket events
 */
export interface TicketEvent {
  type: TicketEventType
  projectId: string
  ticketId: string
  userId?: string // Optional for webhook/system events
  tabId?: string // Optional tab ID for self-skip (when same user has multiple tabs)
  timestamp: number
}

/**
 * Payload for project events
 */
export interface ProjectEvent {
  type: ProjectEventType
  projectId: string
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for label events
 */
export interface LabelEvent {
  type: LabelEventType
  projectId: string
  labelId: string
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for role events
 */
export interface RoleEvent {
  type: RoleEventType
  projectId: string
  roleId: string
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for sprint events
 */
export interface SprintEvent {
  type: SprintEventType
  projectId: string
  sprintId: string
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for board column events
 */
export interface ColumnEvent {
  type: ColumnEventType
  projectId: string
  columnId: string // Empty for column.reordered (bulk operation)
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for user profile events
 */
export interface UserEvent {
  type: UserEventType
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
  changes?: {
    name?: string
    avatar?: string | null
    avatarColor?: string | null
    isSystemAdmin?: boolean
    isActive?: boolean
    mcpKeyUpdated?: boolean
    totpEnabled?: boolean
    sessionInvalidated?: boolean // Forces client to sign out
  }
}

/**
 * Payload for agent events
 */
export interface AgentEvent {
  type: AgentEventType
  agentId: string
  userId: string // Owner of the agent
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
  changes?: {
    name?: string
  }
}

/**
 * Payload for branding events
 */
export interface BrandingEvent {
  type: BrandingEventType
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for settings events
 */
export interface SettingsEvent {
  type: SettingsEventType
  userId: string
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Payload for member events
 */
export interface MemberEvent {
  type: MemberEventType
  memberId: string
  targetUserId: string // The user whose membership changed
  projectId: string
  userId: string // The user who made the change
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
  // Set on member.removed when the whole project was deleted (the membership
  // went with it), so clients can tell that apart from being removed
  projectDeleted?: boolean
  changes?: {
    roleId?: string
    roleName?: string
    previousRoleId?: string
    previousRoleName?: string
  }
}

/**
 * Payload for database events
 */
export interface DatabaseEvent {
  type: DatabaseEventType
  userId: string // The admin who performed the action
  tabId?: string // Optional tab ID for self-skip
  timestamp: number
}

/**
 * Which of a user's open event streams to close:
 *   - 'all': every stream (the session is no longer valid)
 *   - 'projects': every per-project stream (project access must be re-checked)
 *   - { projectId }: the streams of one project (the user left that project)
 */
export type StreamScope = 'all' | 'projects' | { projectId: string }

/** An open SSE response, findable by the user it was opened for. */
interface OpenStream {
  userId: string
  projectId?: string // Set for per-project streams only
  close: () => void
}

/**
 * The channels of the global event streams (`/api/users/events` and
 * `/api/projects/events`). Any signed-in user can open those streams, so an
 * event on one of these channels is delivered per user: see `publish`.
 */
export type GlobalChannel =
  'projects' | 'users' | 'members' | 'roles' | 'settings' | 'branding' | 'database'

/** A global event stream's subscription: the user it was opened for and what it carries. */
interface StreamSubscriber {
  userId: string
  channels: ReadonlySet<GlobalChannel>
  send: (event: unknown) => void
}

/** The users an event is delivered to: everyone with a stream open, or the users listed. */
type Recipients = 'everyone' | ReadonlySet<string>

// In-process observer channels (see `subscribeToProjects` and friends). They
// carry every event unfiltered and are not what the event streams listen to.
const PROJECTS_GLOBAL_CHANNEL = 'projects:global'
const USERS_GLOBAL_CHANNEL = 'users:global'
const BRANDING_GLOBAL_CHANNEL = 'branding:global'
const SETTINGS_GLOBAL_CHANNEL = 'settings:global'
const MEMBERS_GLOBAL_CHANNEL = 'members:global'
const DATABASE_GLOBAL_CHANNEL = 'database:global'
const ROLES_GLOBAL_CHANNEL = 'roles:global'

// What a user event says about a user, by who may read it. Anything else in
// `changes` (the sign-out notice, the API key notice, fields added later) goes
// to the user themselves only.
const USER_CHANGES_FOR_TEAMMATES = ['name', 'avatar', 'avatarColor', 'isActive', 'isSystemAdmin']
const USER_CHANGES_FOR_ADMINS = [...USER_CHANGES_FOR_TEAMMATES, 'totpEnabled']

/**
 * The copy of a user event for readers who may only see some of its changes.
 * Null when nothing in it is for them. An event without `changes` says only
 * "this user changed" and is passed on as it is.
 */
function userEventLimitedTo(event: UserEvent, visible: readonly string[]): UserEvent | null {
  if (!event.changes) return event
  const changes = Object.fromEntries(
    Object.entries(event.changes).filter(([key]) => visible.includes(key)),
  )
  if (Object.keys(changes).length === 0) return null
  return { ...event, changes }
}

/**
 * Event emitter for real-time updates
 * - Ticket, label, sprint and column events are namespaced by project ID; a
 *   per-project stream is opened only for a member (see sse-stream.ts)
 * - Project, member, role, user, agent, settings, branding and database events
 *   travel on the global streams, each to the users who may know about it
 */
class ProjectEventEmitter extends EventEmitter {
  private userConnectionCounts: Map<string, number> = new Map()
  private projectConnectionCounts: Map<string, number> = new Map()
  private openStreams: Set<OpenStream> = new Set()
  private streamSubscribers: Set<StreamSubscriber> = new Set()
  // Deliveries on the global channels, one after the other in emit order.
  // `deliveriesPending` counts those that have not finished.
  private deliveryQueue: Promise<void> = Promise.resolve()
  private deliveriesPending = 0

  constructor() {
    super()
    // Allow many listeners (one per connected client)
    this.setMaxListeners(1000)
  }

  /**
   * Check if a user can open a new connection
   */
  canUserConnect(userId: string): boolean {
    const count = this.userConnectionCounts.get(userId) || 0
    return count < MAX_CONNECTIONS_PER_USER
  }

  /**
   * Check if a project can accept a new connection
   */
  canProjectAcceptConnection(projectId: string): boolean {
    const count = this.projectConnectionCounts.get(projectId) || 0
    return count < MAX_CONNECTIONS_PER_PROJECT
  }

  /**
   * Track a new connection and return a cleanup function
   */
  trackConnection(userId: string, projectId: string): () => void {
    // Increment counts
    this.userConnectionCounts.set(userId, (this.userConnectionCounts.get(userId) || 0) + 1)
    this.projectConnectionCounts.set(
      projectId,
      (this.projectConnectionCounts.get(projectId) || 0) + 1,
    )

    // Return cleanup function
    return () => {
      const userCount = this.userConnectionCounts.get(userId) || 1
      this.userConnectionCounts.set(userId, Math.max(0, userCount - 1))

      const projectCount = this.projectConnectionCounts.get(projectId) || 1
      this.projectConnectionCounts.set(projectId, Math.max(0, projectCount - 1))
    }
  }

  /**
   * Register an open event stream so it can be closed when its user loses
   * access (see `closeUserStreams`). `close` must stop delivery synchronously
   * and be safe to call more than once. Returns an unregister function.
   */
  registerStream(stream: OpenStream): () => void {
    this.openStreams.add(stream)
    return () => {
      this.openStreams.delete(stream)
    }
  }

  /**
   * Close a user's open event streams. Access is only checked when a stream is
   * opened, so anything that takes access away has to end the streams that
   * were opened under it; a client that still has access simply reconnects and
   * is checked again. Returns the number of streams closed.
   */
  closeUserStreams(userId: string, scope: StreamScope = 'all'): number {
    return this.closeStreams((stream) => {
      if (stream.userId !== userId) return false
      if (scope === 'projects' && stream.projectId === undefined) return false
      if (typeof scope === 'object' && stream.projectId !== scope.projectId) return false
      return true
    })
  }

  /**
   * Close every open stream that matches. Returns the number of streams closed.
   */
  private closeStreams(matches: (stream: OpenStream) => boolean): number {
    let closed = 0
    // Copy first: close() unregisters the stream from the set being walked
    for (const stream of [...this.openStreams]) {
      if (!matches(stream)) continue
      this.openStreams.delete(stream)
      try {
        stream.close()
      } catch {
        // One stream failing to close must not keep the others open
      }
      closed++
    }
    return closed
  }

  /**
   * Number of open streams registered for a user
   */
  getUserStreamCount(userId: string): number {
    let count = 0
    for (const stream of this.openStreams) {
      if (stream.userId === userId) count++
    }
    return count
  }

  // --------------------------------------------------------------------------
  // Global event streams: per-user delivery
  // --------------------------------------------------------------------------

  /**
   * Subscribe a user's event stream to global channels. `send` is only called
   * with the events that this user may receive: every `emit*` method below
   * names its audience (see `publish`). This is the only way a route may
   * connect a client to the global channels.
   * Returns an unsubscribe function.
   */
  subscribeUserStream(
    userId: string,
    channels: readonly GlobalChannel[],
    send: (event: unknown) => void,
  ): () => void {
    const subscriber: StreamSubscriber = { userId, channels: new Set(channels), send }
    this.streamSubscribers.add(subscriber)
    return () => {
      this.streamSubscribers.delete(subscriber)
    }
  }

  /**
   * Number of event streams subscribed to a global channel
   */
  getStreamSubscriberCount(channel: GlobalChannel): number {
    let count = 0
    for (const subscriber of this.streamSubscribers) {
      if (subscriber.channels.has(channel)) count++
    }
    return count
  }

  /**
   * Resolves once every event emitted so far has been delivered to the streams
   * (the audience of some events takes a database query to find).
   */
  async whenDelivered(): Promise<void> {
    while (this.deliveriesPending > 0) {
      const queue = this.deliveryQueue
      await queue
      // Nothing was queued behind it meanwhile: there is nothing left to wait for
      if (this.deliveryQueue === queue) return
    }
  }

  /** Hand an event to the streams on a channel whose user is one of the recipients. */
  private sendTo(channel: GlobalChannel, event: unknown, recipients: Recipients): void {
    for (const subscriber of [...this.streamSubscribers]) {
      if (!subscriber.channels.has(channel)) continue
      if (recipients !== 'everyone' && !recipients.has(subscriber.userId)) continue
      try {
        subscriber.send(event)
      } catch {
        // One stream failing must not keep the event from the others
      }
    }
  }

  /** Users with a stream on the channel, other than those already served. */
  private otherSubscribers(channel: GlobalChannel, served: ReadonlySet<string>): string[] {
    const userIds = new Set<string>()
    for (const subscriber of this.streamSubscribers) {
      if (subscriber.channels.has(channel) && !served.has(subscriber.userId)) {
        userIds.add(subscriber.userId)
      }
    }
    return [...userIds]
  }

  /**
   * Run a delivery after the ones before it, so that every stream receives
   * events in the order they were emitted. With nothing pending it starts at
   * once, and whatever it does before its first `await` has happened when the
   * `emit*` call returns. A delivery that fails is logged and delivers nothing
   * more: an audience that cannot be determined gets no event.
   */
  private inOrder(deliver: () => Promise<void> | undefined): void {
    const failed = (error: unknown) => {
      console.error('Failed to deliver a real-time event:', loggableError(error))
    }
    const track = (pending: Promise<void>) => {
      this.deliveriesPending++
      this.deliveryQueue = pending.catch(failed).finally(() => {
        this.deliveriesPending--
      })
    }
    if (this.deliveriesPending > 0) {
      track(this.deliveryQueue.then(deliver))
      return
    }
    try {
      const pending = deliver()
      if (pending) track(pending)
    } catch (error) {
      failed(error)
    }
  }

  /**
   * Deliver an event on a global channel to the users who may know about it:
   *   - `known`: users the event itself names (who made the change, who it is
   *     about, and anyone the caller lists because the database no longer
   *     links them to it). They get it without a query.
   *   - whoever else `resolve` picks from the other users with a stream open
   *     (`candidates`): one database query per event, see event-audience.ts.
   * Nobody else receives it.
   */
  private publish(
    channel: GlobalChannel,
    event: unknown,
    known: ReadonlyArray<string | undefined>,
    resolve: (candidates: string[]) => Promise<string[]>,
  ): void {
    this.inOrder(() => {
      const served = new Set(known.filter((id): id is string => !!id))
      this.sendTo(channel, event, served)
      const candidates = this.otherSubscribers(channel, served)
      if (candidates.length === 0) return undefined
      return resolve(candidates).then((audience) => {
        this.sendTo(channel, event, new Set(audience.filter((id) => !served.has(id))))
      })
    })
  }

  // --------------------------------------------------------------------------
  // Per-project events
  // --------------------------------------------------------------------------

  /**
   * Emit a ticket event to all subscribers of a project
   */
  emitTicketEvent(event: TicketEvent) {
    this.emit(`project:${event.projectId}`, event)
  }

  /**
   * Emit a label event to all subscribers of a project
   */
  emitLabelEvent(event: LabelEvent) {
    this.emit(`project:${event.projectId}`, event)
  }

  /**
   * Emit a role event to all subscribers of a project, and on the global role
   * channel: what a role grants decides what its members may do, and their
   * tabs must hear of it on any page (the user stream carries it), not only on
   * the project pages that hold the project stream open.
   * Global audience: the project's members and system admins.
   */
  emitRoleEvent(event: RoleEvent) {
    this.emit(`project:${event.projectId}`, event)
    this.emit(ROLES_GLOBAL_CHANNEL, event)
    this.publish('roles', event, [event.userId], (candidates) =>
      resolveProjectAudience(event.projectId, candidates),
    )
  }

  /**
   * Observe the role events of every project, unfiltered, inside the server.
   * Not for client streams: those use `subscribeUserStream`.
   * Returns an unsubscribe function
   */
  subscribeToRoles(callback: (event: RoleEvent) => void): () => void {
    this.on(ROLES_GLOBAL_CHANNEL, callback)
    return () => this.off(ROLES_GLOBAL_CHANNEL, callback)
  }

  /**
   * Emit a sprint event to all subscribers of a project
   */
  emitSprintEvent(event: SprintEvent) {
    this.emit(`project:${event.projectId}`, event)
  }

  /**
   * Emit a column event to all subscribers of a project
   */
  emitColumnEvent(event: ColumnEvent) {
    this.emit(`project:${event.projectId}`, event)
  }

  /**
   * Subscribe to events for a specific project (tickets, labels, roles, sprints, and columns)
   * Returns an unsubscribe function
   */
  subscribeToProject(
    projectId: string,
    callback: (event: TicketEvent | LabelEvent | RoleEvent | SprintEvent | ColumnEvent) => void,
  ): () => void {
    const eventName = `project:${projectId}`
    this.on(eventName, callback)
    return () => this.off(eventName, callback)
  }

  /**
   * Get the number of listeners for a project
   */
  getProjectListenerCount(projectId: string): number {
    return this.listenerCount(`project:${projectId}`)
  }

  /**
   * Emit a project event (global channel).
   * Audience: the project's members and system admins. A deleted project has
   * no members left to look up: pass the users who were its members as
   * `recipients`, so that their tabs learn it is gone.
   */
  emitProjectEvent(event: ProjectEvent, options: { recipients?: readonly string[] } = {}) {
    this.emit(PROJECTS_GLOBAL_CHANNEL, event)
    this.publish('projects', event, [event.userId, ...(options.recipients ?? [])], (candidates) =>
      resolveProjectAudience(event.projectId, candidates),
    )
  }

  /**
   * Observe every project event (create, update, delete), unfiltered, inside
   * the server. Not for client streams: those use `subscribeUserStream`.
   * Returns an unsubscribe function
   */
  subscribeToProjects(callback: (event: ProjectEvent) => void): () => void {
    this.on(PROJECTS_GLOBAL_CHANNEL, callback)
    return () => this.off(PROJECTS_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global project events
   */
  getProjectsListenerCount(): number {
    return this.listenerCount(PROJECTS_GLOBAL_CHANNEL)
  }

  /**
   * Emit a user event (global channel).
   * Audience: the user themselves (the whole event), system admins (profile,
   * account state and 2FA changes) and the users who share a project with
   * them (profile and account state changes). The sign-out notice
   * (`sessionInvalidated`) and the API key notice reach the user only.
   */
  emitUserEvent(event: UserEvent) {
    const sessionEnded = event.changes?.sessionInvalidated || event.changes?.isActive === false
    this.emit(USERS_GLOBAL_CHANNEL, event)
    if (sessionEnded || event.changes?.isSystemAdmin === false) {
      // Disabled, deleted, password changed or no longer a system admin (who
      // can open any project's stream): the per-project streams end now. After
      // a demotion they reconnect and membership is checked again.
      this.closeUserStreams(event.userId, 'projects')
    }
    this.inOrder(() => {
      // Deliver first, so the user's own tabs still get the notice that tells
      // them to sign out; then end the streams it travelled on.
      const self = new Set([event.userId])
      this.sendTo('users', event, self)
      if (sessionEnded) this.closeUserStreams(event.userId, 'all')

      const forAdmins = userEventLimitedTo(event, USER_CHANGES_FOR_ADMINS)
      const forTeammates = userEventLimitedTo(event, USER_CHANGES_FOR_TEAMMATES)
      if (!forAdmins && !forTeammates) return undefined
      const candidates = this.otherSubscribers('users', self)
      if (candidates.length === 0) return undefined
      return resolveUserAudience(event.userId, candidates).then(({ admins, teammates }) => {
        const adminIds = new Set(admins.filter((id) => id !== event.userId))
        if (forAdmins) this.sendTo('users', forAdmins, adminIds)
        if (forTeammates) {
          const teammateIds = teammates.filter((id) => id !== event.userId && !adminIds.has(id))
          this.sendTo('users', forTeammates, new Set(teammateIds))
        }
      })
    })
  }

  /**
   * Emit an agent event (global channel, on the user streams).
   * Audience: the agent's owner, system admins and the users who share a
   * project with the owner (they see the agent's name on tickets).
   */
  emitAgentEvent(event: AgentEvent) {
    this.emit(USERS_GLOBAL_CHANNEL, event)
    this.publish('users', event, [event.userId], async (candidates) => {
      const { admins, teammates } = await resolveUserAudience(event.userId, candidates)
      return [...admins, ...teammates]
    })
  }

  /**
   * Observe every user and agent event, unfiltered, inside the server.
   * Not for client streams: those use `subscribeUserStream`.
   * Returns an unsubscribe function
   */
  subscribeToUsers(callback: (event: UserEvent) => void): () => void {
    this.on(USERS_GLOBAL_CHANNEL, callback)
    return () => this.off(USERS_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global user events
   */
  getUsersListenerCount(): number {
    return this.listenerCount(USERS_GLOBAL_CHANNEL)
  }

  /**
   * Emit a branding event (global channel).
   * Audience: everyone. The app name and logo are public (the login page
   * shows them).
   */
  emitBrandingEvent(event: BrandingEvent) {
    this.emit(BRANDING_GLOBAL_CHANNEL, event)
    this.inOrder(() => {
      this.sendTo('branding', event, 'everyone')
      return undefined
    })
  }

  /**
   * Subscribe to global branding events
   * Returns an unsubscribe function
   */
  subscribeToBranding(callback: (event: BrandingEvent) => void): () => void {
    this.on(BRANDING_GLOBAL_CHANNEL, callback)
    return () => this.off(BRANDING_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global branding events
   */
  getBrandingListenerCount(): number {
    return this.listenerCount(BRANDING_GLOBAL_CHANNEL)
  }

  /**
   * Emit a settings event (global channel).
   * Audience: system admins, the only users who can read those settings.
   */
  emitSettingsEvent(event: SettingsEvent) {
    this.emit(SETTINGS_GLOBAL_CHANNEL, event)
    this.publish('settings', event, [event.userId], resolveSystemAdmins)
  }

  /**
   * Subscribe to global settings events
   * Returns an unsubscribe function
   */
  subscribeToSettings(callback: (event: SettingsEvent) => void): () => void {
    this.on(SETTINGS_GLOBAL_CHANNEL, callback)
    return () => this.off(SETTINGS_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global settings events
   */
  getSettingsListenerCount(): number {
    return this.listenerCount(SETTINGS_GLOBAL_CHANNEL)
  }

  /**
   * Emit a member event (global channel).
   * Audience: the project's members, system admins and the user whose
   * membership changed (after a removal, or the deletion of the project, that
   * user is no longer a member: this event is how their tab learns it).
   */
  emitMemberEvent(event: MemberEvent) {
    this.emit(MEMBERS_GLOBAL_CHANNEL, event)
    if (event.type === 'member.removed') {
      // The removed user must stop receiving that project's events now, not
      // when their tab happens to close
      this.closeUserStreams(event.targetUserId, { projectId: event.projectId })
    }
    this.publish('members', event, [event.targetUserId, event.userId], (candidates) =>
      resolveProjectAudience(event.projectId, candidates),
    )
  }

  /**
   * Observe every member event, unfiltered, inside the server.
   * Not for client streams: those use `subscribeUserStream`.
   * Returns an unsubscribe function
   */
  subscribeToMembers(callback: (event: MemberEvent) => void): () => void {
    this.on(MEMBERS_GLOBAL_CHANNEL, callback)
    return () => this.off(MEMBERS_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global member events
   */
  getMembersListenerCount(): number {
    return this.listenerCount(MEMBERS_GLOBAL_CHANNEL)
  }

  /**
   * Emit a database event (global channel), then end the streams whose access
   * the operation removed.
   * Audience: everyone (every tab has to refetch or sign out).
   *   - `database.projects.wiped`: every project is gone, so every per-project
   *     stream ends. Accounts are untouched; the global streams stay.
   *   - `database.wiped` (wipe or import): every account was deleted or
   *     replaced, so every stream ends once it has carried the notice. The
   *     exception is the global streams of the admin who ran it: their tab is
   *     showing the result and signs itself out, and an ended stream would
   *     make it leave for the login page first.
   */
  emitDatabaseEvent(event: DatabaseEvent) {
    this.emit(DATABASE_GLOBAL_CHANNEL, event)
    this.closeStreams((stream) => stream.projectId !== undefined)
    this.inOrder(() => {
      this.sendTo('database', event, 'everyone')
      if (event.type === 'database.wiped') {
        this.closeStreams((stream) => stream.userId !== event.userId)
      }
      return undefined
    })
  }

  /**
   * Subscribe to global database events
   * Returns an unsubscribe function
   */
  subscribeToDatabase(callback: (event: DatabaseEvent) => void): () => void {
    this.on(DATABASE_GLOBAL_CHANNEL, callback)
    return () => this.off(DATABASE_GLOBAL_CHANNEL, callback)
  }

  /**
   * Get the number of listeners for global database events
   */
  getDatabaseListenerCount(): number {
    return this.listenerCount(DATABASE_GLOBAL_CHANNEL)
  }
}

// Use globalThis to ensure singleton across module reloads in Next.js
// This pattern ensures the same EventEmitter instance is used across all API routes
const globalForEvents = globalThis as unknown as {
  projectEvents: ProjectEventEmitter | undefined
}

// Always store in globalThis to ensure singleton across different module loads
if (!globalForEvents.projectEvents) {
  globalForEvents.projectEvents = new ProjectEventEmitter()
}

export const projectEvents = globalForEvents.projectEvents
