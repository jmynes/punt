import { EventEmitter } from 'node:events'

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

// Global channel for project-level events (visible to all authenticated users)
const PROJECTS_GLOBAL_CHANNEL = 'projects:global'
// Global channel for user profile events (visible to all authenticated users)
const USERS_GLOBAL_CHANNEL = 'users:global'
// Global channel for branding events (visible to all authenticated users)
const BRANDING_GLOBAL_CHANNEL = 'branding:global'
// Global channel for settings events (visible to all authenticated users)
const SETTINGS_GLOBAL_CHANNEL = 'settings:global'
// Global channel for member events (visible to all authenticated users)
const MEMBERS_GLOBAL_CHANNEL = 'members:global'
// Global channel for database events (visible to all authenticated users)
const DATABASE_GLOBAL_CHANNEL = 'database:global'
// Global channel for role events (visible to all authenticated users)
const ROLES_GLOBAL_CHANNEL = 'roles:global'

/**
 * Event emitter for real-time updates
 * - Ticket events are namespaced by project ID so clients only receive relevant updates
 * - Project events use a global channel since all users need to see project list changes
 */
class ProjectEventEmitter extends EventEmitter {
  private userConnectionCounts: Map<string, number> = new Map()
  private projectConnectionCounts: Map<string, number> = new Map()
  private openStreams: Set<OpenStream> = new Set()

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
    let closed = 0
    // Copy first: close() unregisters the stream from the set being walked
    for (const stream of [...this.openStreams]) {
      if (stream.userId !== userId) continue
      if (scope === 'projects' && stream.projectId === undefined) continue
      if (typeof scope === 'object' && stream.projectId !== scope.projectId) continue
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
   */
  emitRoleEvent(event: RoleEvent) {
    this.emit(`project:${event.projectId}`, event)
    this.emit(ROLES_GLOBAL_CHANNEL, event)
  }

  /**
   * Subscribe to role events of every project (global channel)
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
   * Emit a project event to all subscribers (global channel)
   */
  emitProjectEvent(event: ProjectEvent) {
    this.emit(PROJECTS_GLOBAL_CHANNEL, event)
  }

  /**
   * Subscribe to global project events (create, update, delete)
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
   * Emit a user profile event to all subscribers (global channel)
   */
  emitUserEvent(event: UserEvent) {
    // Deliver first, so the user's own tabs still get the notice that tells
    // them to sign out; then end what that user was streaming.
    this.emit(USERS_GLOBAL_CHANNEL, event)
    if (event.changes?.sessionInvalidated || event.changes?.isActive === false) {
      // Disabled, deleted or password changed: no stream of theirs may go on
      this.closeUserStreams(event.userId, 'all')
    } else if (event.changes?.isSystemAdmin === false) {
      // System admins can open any project's stream. After a demotion the
      // per-project streams reconnect and membership is checked again.
      this.closeUserStreams(event.userId, 'projects')
    }
  }

  /**
   * Emit an agent event to all subscribers (global channel)
   */
  emitAgentEvent(event: AgentEvent) {
    this.emit(USERS_GLOBAL_CHANNEL, event)
  }

  /**
   * Subscribe to global user profile events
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
   * Emit a branding event to all subscribers (global channel)
   */
  emitBrandingEvent(event: BrandingEvent) {
    this.emit(BRANDING_GLOBAL_CHANNEL, event)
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
   * Emit a settings event to all subscribers (global channel)
   */
  emitSettingsEvent(event: SettingsEvent) {
    this.emit(SETTINGS_GLOBAL_CHANNEL, event)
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
   * Emit a member event to all subscribers (global channel)
   */
  emitMemberEvent(event: MemberEvent) {
    this.emit(MEMBERS_GLOBAL_CHANNEL, event)
    if (event.type === 'member.removed') {
      // The removed user must stop receiving that project's events now, not
      // when their tab happens to close
      this.closeUserStreams(event.targetUserId, { projectId: event.projectId })
    }
  }

  /**
   * Subscribe to global member events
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
   * Emit a database event to all subscribers (global channel)
   */
  emitDatabaseEvent(event: DatabaseEvent) {
    this.emit(DATABASE_GLOBAL_CHANNEL, event)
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
