/**
 * Demo storage layer using localStorage
 *
 * Provides CRUD operations that mirror the API responses,
 * allowing the app to run entirely client-side in demo mode.
 */

import { resolveSprintName } from '@/lib/sprint-utils'
import { applyPlacements, sortByRank } from '@/lib/ticket-order'
import type {
  ColumnWithTickets,
  IssueType,
  LabelSummary,
  Priority,
  SprintSummary,
  TicketWithRelations,
  UserSummary,
} from '@/types'
import { DEMO_STORAGE_PREFIX, DEMO_TEAM_MEMBERS, DEMO_USER } from './demo-config'
import {
  DEMO_COLUMNS,
  DEMO_LABELS,
  DEMO_PROJECTS,
  DEMO_ROLE_MEMBER,
  DEMO_ROLES,
  DEMO_SPRINTS,
  DEMO_TEAM_SUMMARIES,
  DEMO_TICKETS,
  DEMO_USER_SUMMARY,
  type DemoColumn,
  type DemoProject,
  getDemoMembersForProject,
  getDemoRolesForProject,
} from './demo-data'

// Storage keys
const KEYS = {
  initialized: `${DEMO_STORAGE_PREFIX}initialized`,
  projects: `${DEMO_STORAGE_PREFIX}projects`,
  columns: (projectId: string) => `${DEMO_STORAGE_PREFIX}columns-${projectId}`,
  tickets: (projectId: string) => `${DEMO_STORAGE_PREFIX}tickets-${projectId}`,
  labels: (projectId: string) => `${DEMO_STORAGE_PREFIX}labels-${projectId}`,
  sprints: (projectId: string) => `${DEMO_STORAGE_PREFIX}sprints-${projectId}`,
  sprintCounter: (projectId: string) => `${DEMO_STORAGE_PREFIX}sprint-counter-${projectId}`,
  comments: (projectId: string, ticketId: string) =>
    `${DEMO_STORAGE_PREFIX}comments-${projectId}-${ticketId}`,
  ticketLinks: (projectId: string) => `${DEMO_STORAGE_PREFIX}ticket-links-${projectId}`,
  members: (projectId: string) => `${DEMO_STORAGE_PREFIX}members-${projectId}`,
  roles: (projectId: string) => `${DEMO_STORAGE_PREFIX}roles-${projectId}`,
  ticketCounter: (projectId: string) => `${DEMO_STORAGE_PREFIX}ticket-counter-${projectId}`,
}

/** Ids handed out since the page loaded, across every kind of row. */
const issuedIds = new Set<string>()

/**
 * An id for a new demo row: `<prefix>-<time>`, with a counter appended when
 * that is taken. The time alone is not unique: rows created together (several
 * tickets pasted at once, labels created in a loop) share a millisecond.
 *
 * @param existing rows the id must not collide with (those already stored)
 */
export function uniqueDemoId(prefix: string, existing: Iterable<{ id: string }> = []): string {
  const taken = new Set(issuedIds)
  for (const row of existing) taken.add(row.id)

  const base = `${prefix}-${Date.now()}`
  let id = base
  for (let suffix = 2; taken.has(id); suffix++) {
    id = `${base}-${suffix}`
  }
  issuedIds.add(id)
  return id
}

// Type for project summary (what useProjects returns)
export interface ProjectSummary {
  id: string
  name: string
  key: string
  description?: string | null
  color: string
  role: string
}

/** A membership as stored: the role is named by id, its details come from the roles */
interface StoredMember {
  id: string
  userId: string
  roleId: string
}

/** A membership as the members list shows it. */
export interface DemoMember extends StoredMember {
  overrides: null
  role: (typeof DEMO_ROLES)[number]
  user: UserSummary
}

/** @returns null when the demo has no such user */
function toDemoMember({ id, userId, roleId }: StoredMember): DemoMember | null {
  const user = [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES].find((u) => u.id === userId)
  if (!user) return null
  const role = DEMO_ROLES.find((r) => r.id === roleId) ?? DEMO_ROLE_MEMBER
  return { id, userId, roleId: role.id, overrides: null, role, user }
}

/**
 * Demo storage class for localStorage operations
 */
class DemoStorage {
  private isClient = typeof window !== 'undefined'

  /**
   * Initialize demo storage with seed data if not already initialized
   */
  initialize(): void {
    if (!this.isClient) return

    const initialized = localStorage.getItem(KEYS.initialized)
    if (initialized === 'true') {
      return
    }

    // Seed projects
    const projects: ProjectSummary[] = DEMO_PROJECTS.map((p) => ({
      id: p.id,
      name: p.name,
      key: p.key,
      description: p.description,
      color: p.color,
      role: 'owner',
    }))
    localStorage.setItem(KEYS.projects, JSON.stringify(projects))

    // Seed columns, tickets, labels, sprints, members, roles per project
    for (const project of DEMO_PROJECTS) {
      const projectColumns = DEMO_COLUMNS.filter((c) => c.projectId === project.id)
      localStorage.setItem(KEYS.columns(project.id), JSON.stringify(projectColumns))

      const projectTickets = DEMO_TICKETS.filter((t) => t.projectId === project.id)
      localStorage.setItem(KEYS.tickets(project.id), JSON.stringify(projectTickets))

      const projectLabels = DEMO_LABELS.filter((l) => l.projectId === project.id)
      localStorage.setItem(KEYS.labels(project.id), JSON.stringify(projectLabels))

      const projectSprints = DEMO_SPRINTS.filter((s) => s.projectId === project.id)
      localStorage.setItem(KEYS.sprints(project.id), JSON.stringify(projectSprints))

      // Initialize empty ticket links
      localStorage.setItem(KEYS.ticketLinks(project.id), JSON.stringify([]))

      // Seed members with varied roles per project
      const projectMembers = getDemoMembersForProject(project.id)
      localStorage.setItem(KEYS.members(project.id), JSON.stringify(projectMembers))

      // Seed all default roles (Owner, Admin, Member)
      localStorage.setItem(KEYS.roles(project.id), JSON.stringify(DEMO_ROLES))

      // Set initial ticket counter
      const maxTicketNumber = Math.max(...projectTickets.map((t) => t.number), 0)
      localStorage.setItem(KEYS.ticketCounter(project.id), String(maxTicketNumber + 1))
    }

    localStorage.setItem(KEYS.initialized, 'true')
  }

  /**
   * Reset demo storage to initial state
   */
  reset(): void {
    if (!this.isClient) return

    // Clear all demo keys
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(DEMO_STORAGE_PREFIX)) {
        localStorage.removeItem(key)
      }
    }

    // Re-initialize
    this.initialize()
  }

  // ============================================================================
  // Projects
  // ============================================================================

  getProjects(): ProjectSummary[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.projects)
    return data ? JSON.parse(data) : []
  }

  getProject(id: string): DemoProject | null {
    const projects = this.getProjects()
    const project = projects.find((p) => p.id === id)
    if (!project) return null
    return {
      ...project,
      description: project.description ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
  }

  createProject(data: {
    name: string
    key: string
    color: string
    description?: string
  }): ProjectSummary {
    const projects = this.getProjects()
    const newProject: ProjectSummary = {
      id: uniqueDemoId('demo-project', projects),
      name: data.name,
      key: data.key,
      color: data.color,
      description: data.description,
      role: 'owner',
    }
    projects.push(newProject)
    localStorage.setItem(KEYS.projects, JSON.stringify(projects))

    // Initialize empty columns, tickets, labels, sprints, members, roles for new project
    const defaultColumns: DemoColumn[] = ['To Do', 'In Progress', 'Review', 'Done'].map(
      (name, order) => ({
        id: uniqueDemoId('demo-col'),
        name,
        order,
        projectId: newProject.id,
      }),
    )
    localStorage.setItem(KEYS.columns(newProject.id), JSON.stringify(defaultColumns))
    localStorage.setItem(KEYS.tickets(newProject.id), JSON.stringify([]))
    localStorage.setItem(KEYS.labels(newProject.id), JSON.stringify([]))
    localStorage.setItem(KEYS.sprints(newProject.id), JSON.stringify([]))
    // Initialize members with demo user as owner and all default roles
    localStorage.setItem(
      KEYS.members(newProject.id),
      JSON.stringify(getDemoMembersForProject(newProject.id)),
    )
    localStorage.setItem(KEYS.roles(newProject.id), JSON.stringify(DEMO_ROLES))
    localStorage.setItem(KEYS.ticketCounter(newProject.id), '1')

    return newProject
  }

  updateProject(
    id: string,
    data: { name?: string; key?: string; color?: string; description?: string | null },
  ): ProjectSummary | null {
    const projects = this.getProjects()
    const index = projects.findIndex((p) => p.id === id)
    if (index === -1) return null

    projects[index] = { ...projects[index], ...data }
    localStorage.setItem(KEYS.projects, JSON.stringify(projects))
    return projects[index]
  }

  deleteProject(id: string): void {
    const projects = this.getProjects().filter((p) => p.id !== id)
    localStorage.setItem(KEYS.projects, JSON.stringify(projects))

    // Clean up project-related data
    localStorage.removeItem(KEYS.columns(id))
    localStorage.removeItem(KEYS.tickets(id))
    localStorage.removeItem(KEYS.labels(id))
    localStorage.removeItem(KEYS.sprints(id))
    localStorage.removeItem(KEYS.sprintCounter(id))
    localStorage.removeItem(KEYS.members(id))
    localStorage.removeItem(KEYS.roles(id))
    localStorage.removeItem(KEYS.ticketCounter(id))
  }

  // ============================================================================
  // Columns
  // ============================================================================

  getColumns(projectId: string): DemoColumn[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.columns(projectId))
    return data ? JSON.parse(data) : []
  }

  getColumnsWithTickets(projectId: string): ColumnWithTickets[] {
    const columns = this.getColumns(projectId)
    const tickets = this.getTickets(projectId)

    return columns.map((col) => ({
      id: col.id,
      name: col.name,
      icon: col.icon ?? null,
      color: col.color ?? null,
      order: col.order,
      projectId: col.projectId,
      tickets: tickets.filter((t) => t.columnId === col.id).sort((a, b) => a.order - b.order),
    }))
  }

  createColumn(
    projectId: string,
    data: { name: string; icon?: string | null; color?: string | null },
  ): DemoColumn {
    const columns = this.getColumns(projectId)
    const newColumn: DemoColumn = {
      id: uniqueDemoId('demo-col', columns),
      name: data.name,
      icon: data.icon ?? null,
      color: data.color ?? null,
      order: columns.length,
      projectId,
    }
    columns.push(newColumn)
    localStorage.setItem(KEYS.columns(projectId), JSON.stringify(columns))
    return newColumn
  }

  updateColumn(
    projectId: string,
    columnId: string,
    data: { name?: string; icon?: string | null; color?: string | null },
  ): DemoColumn | null {
    const columns = this.getColumns(projectId)
    const index = columns.findIndex((c) => c.id === columnId)
    if (index === -1) return null
    columns[index] = { ...columns[index], ...data }
    localStorage.setItem(KEYS.columns(projectId), JSON.stringify(columns))
    return columns[index]
  }

  /**
   * Delete a column. Its tickets go to the bottom of `moveTicketsTo`, in the
   * order they had, by the rule the server uses.
   *
   * @returns the ids of the tickets it moved
   */
  deleteColumn(projectId: string, columnId: string, moveTicketsTo?: string): string[] {
    const tickets = this.getTickets(projectId)
    const leaving = sortByRank(tickets.filter((t) => t.columnId === columnId)).map((t) => t.id)
    if (moveTicketsTo && leaving.length > 0) {
      const placed = applyPlacements(tickets, [{ ticketIds: leaving, columnId: moveTicketsTo }])
      const places = new Map(placed.map(({ id, columnId, order }) => [id, { columnId, order }]))
      localStorage.setItem(
        KEYS.tickets(projectId),
        JSON.stringify(tickets.map((t) => ({ ...t, ...places.get(t.id) }))),
      )
    }

    const columns = this.getColumns(projectId).filter((c) => c.id !== columnId)
    // Reorder remaining columns
    for (let i = 0; i < columns.length; i++) {
      columns[i].order = i
    }
    localStorage.setItem(KEYS.columns(projectId), JSON.stringify(columns))
    return moveTicketsTo ? leaving : []
  }

  reorderColumns(projectId: string, columnIds: string[]): void {
    const columns = this.getColumns(projectId)
    const reordered = columnIds
      .map((id, index) => {
        const col = columns.find((c) => c.id === id)
        if (!col) return null
        return { ...col, order: index }
      })
      .filter((c): c is DemoColumn => c !== null)
    localStorage.setItem(KEYS.columns(projectId), JSON.stringify(reordered))
  }

  // ============================================================================
  // Tickets
  // ============================================================================

  getTickets(projectId: string): TicketWithRelations[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.tickets(projectId))
    if (!data) return []

    // Parse and revive dates
    const tickets: TicketWithRelations[] = JSON.parse(data)
    return tickets.map(this.reviveTicketDates)
  }

  getTicket(projectId: string, ticketId: string): TicketWithRelations | null {
    const tickets = this.getTickets(projectId)
    return tickets.find((t) => t.id === ticketId) || null
  }

  private getNextTicketNumber(projectId: string): number {
    const counter = localStorage.getItem(KEYS.ticketCounter(projectId))
    const num = counter ? Number.parseInt(counter, 10) : 1
    localStorage.setItem(KEYS.ticketCounter(projectId), String(num + 1))
    return num
  }

  /** Make sure the counter is past a number that is in use. */
  private retireTicketNumber(projectId: string, number: number): void {
    const counter = localStorage.getItem(KEYS.ticketCounter(projectId))
    const next = counter ? Number.parseInt(counter, 10) : 1
    if (next <= number) {
      localStorage.setItem(KEYS.ticketCounter(projectId), String(number + 1))
    }
  }

  /** Create a ticket with the project's next number. */
  createTicket(
    projectId: string,
    columnId: string,
    data: Partial<TicketWithRelations> & { title: string },
  ): TicketWithRelations {
    const tickets = this.getTickets(projectId)
    const ticketNumber = this.getNextTicketNumber(projectId)

    // A ticket's order is its rank in the project (src/lib/ticket-order.ts):
    // one past the highest puts it at the bottom of its column
    const maxOrder = tickets.length > 0 ? Math.max(...tickets.map((t) => t.order)) : -1

    const newTicket: TicketWithRelations = {
      id: uniqueDemoId('demo-ticket', tickets),
      number: ticketNumber,
      title: data.title,
      description: data.description ?? null,
      type: (data.type as IssueType) ?? 'task',
      priority: (data.priority as Priority) ?? 'medium',
      order: maxOrder + 1,
      storyPoints: data.storyPoints ?? null,
      estimate: data.estimate ?? null,
      startDate: data.startDate ?? null,
      dueDate: data.dueDate ?? null,
      resolution: data.resolution ?? null,
      resolvedAt: data.resolvedAt ?? null,
      environment: data.environment ?? null,
      affectedVersion: data.affectedVersion ?? null,
      fixVersion: data.fixVersion ?? null,
      createdAt: data.createdAt ?? new Date(),
      updatedAt: new Date(),
      projectId,
      columnId,
      assigneeId: data.assigneeId ?? null,
      creatorId: data.creator?.id ?? DEMO_USER.id,
      sprintId: data.sprintId ?? null,
      parentId: data.parentId ?? null,
      isCarriedOver: false,
      carriedFromSprintId: null,
      carriedOverCount: 0,
      createdByAgentId: null,
      createdByAgent: null,
      createdByAgentIdSnapshot: null,
      createdByAgentName: null,
      createdByAgentOwnerName: null,
      assignee: data.assignee ?? null,
      creator: data.creator ?? DEMO_USER_SUMMARY,
      sprint: data.sprint ?? null,
      carriedFromSprint: null,
      labels: data.labels ?? [],
      watchers: data.watchers ?? [],
    }

    tickets.push(newTicket)
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))

    return newTicket
  }

  updateTicket(
    projectId: string,
    ticketId: string,
    updates: Partial<TicketWithRelations>,
  ): TicketWithRelations | null {
    const tickets = this.getTickets(projectId)
    const index = tickets.findIndex((t) => t.id === ticketId)
    if (index === -1) return null

    tickets[index] = {
      ...tickets[index],
      ...updates,
      updatedAt: new Date(),
    }
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))

    return tickets[index]
  }

  /**
   * Give a ticket its column and rank. Not an edit of the ticket: it keeps
   * its `updatedAt`, like a ticket on the server that another one moved past.
   */
  setTicketPlace(
    projectId: string,
    ticketId: string,
    place: { columnId: string; order: number },
  ): void {
    const tickets = this.getTickets(projectId)
    const ticket = tickets.find((t) => t.id === ticketId)
    if (!ticket) return
    ticket.columnId = place.columnId
    ticket.order = place.order
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))
  }

  /**
   * Move a ticket to another project, by the rules of the server's move route:
   * it keeps its id, content and comments, gets the target's next number, and
   * goes to the bottom of the target's first column. What belongs to the
   * project it leaves is cleared (sprint, labels, parent, links, resolution),
   * and so are an assignee and watchers who are not members of the target.
   *
   * @returns the ticket as it is now; null when there is no such ticket
   */
  moveTicketToProject(
    sourceProjectId: string,
    ticketId: string,
    targetProjectId: string,
  ): TicketWithRelations | null {
    const sourceTickets = this.getTickets(sourceProjectId)
    const ticket = sourceTickets.find((t) => t.id === ticketId)
    const columns = this.getColumns(targetProjectId).sort((a, b) => a.order - b.order)
    if (!ticket || columns.length === 0) return null

    // The number it leaves behind is never given to another ticket
    this.retireTicketNumber(sourceProjectId, ticket.number)
    const members = new Set(this.getMembers(targetProjectId).map((m) => m.userId))
    const targetTickets = this.getTickets(targetProjectId)
    const assigned = ticket.assigneeId !== null && members.has(ticket.assigneeId)
    const moved: TicketWithRelations = {
      ...ticket,
      projectId: targetProjectId,
      number: this.getNextTicketNumber(targetProjectId),
      columnId: columns[0].id,
      order: Math.max(-1, ...targetTickets.map((t) => t.order)) + 1,
      sprintId: null,
      sprint: null,
      parentId: null,
      labels: [],
      assigneeId: assigned ? ticket.assigneeId : null,
      assignee: assigned ? ticket.assignee : null,
      watchers: ticket.watchers.filter((watcher) => members.has(watcher.id)),
      isCarriedOver: false,
      carriedFromSprintId: null,
      carriedFromSprint: null,
      carriedOverCount: 0,
      resolution: null,
      resolvedAt: null,
      updatedAt: new Date(),
    }

    localStorage.setItem(
      KEYS.tickets(sourceProjectId),
      JSON.stringify(
        sourceTickets
          .filter((t) => t.id !== ticketId)
          // Its subtasks stay behind and lose their parent
          .map((t) => (t.parentId === ticketId ? { ...t, parentId: null } : t)),
      ),
    )
    localStorage.setItem(KEYS.tickets(targetProjectId), JSON.stringify([...targetTickets, moved]))

    localStorage.setItem(
      KEYS.ticketLinks(sourceProjectId),
      JSON.stringify(
        this.getAllTicketLinks(sourceProjectId).filter(
          (l) => l.sourceTicketId !== ticketId && l.targetTicketId !== ticketId,
        ),
      ),
    )

    // Comments are stored per project and ticket, the project named as the page
    // that wrote them names it: by key or by id
    const source = this.getProject(sourceProjectId)
    const target = this.getProject(targetProjectId)
    for (const [from, to] of [
      [sourceProjectId, targetProjectId],
      [source?.key, target?.key],
    ]) {
      const comments = from && to ? localStorage.getItem(KEYS.comments(from, ticketId)) : null
      if (!from || !to || comments === null) continue
      localStorage.setItem(KEYS.comments(to, ticketId), comments)
      localStorage.removeItem(KEYS.comments(from, ticketId))
    }
    return moved
  }

  /**
   * Delete a ticket and return it as it was, so the delete can be undone
   * (`restoreTicket`). Null when there was no such ticket.
   */
  deleteTicket(projectId: string, ticketId: string): TicketWithRelations | null {
    const tickets = this.getTickets(projectId)
    const deleted = tickets.find((t) => t.id === ticketId) ?? null
    localStorage.setItem(
      KEYS.tickets(projectId),
      JSON.stringify(tickets.filter((t) => t.id !== ticketId)),
    )
    return deleted
  }

  /**
   * Bring a deleted ticket back as it was, under its own id and number. Its
   * comments and links were kept under that id and return with it. Labels and
   * a sprint that were deleted in the meantime are left out.
   *
   * @returns the ticket and what was left out, as phrases
   * @throws when the ticket's id or number is in use
   */
  restoreTicket(
    projectId: string,
    deleted: TicketWithRelations,
  ): { ticket: TicketWithRelations; notes: string[] } {
    const tickets = this.getTickets(projectId)
    if (tickets.some((t) => t.id === deleted.id || t.number === deleted.number)) {
      const key = this.getProject(projectId)?.key
      throw new Error(
        `${key ? `${key}-${deleted.number}` : `Ticket ${deleted.number}`} cannot be restored: its number is in use or the ticket still exists`,
      )
    }
    this.retireTicketNumber(projectId, deleted.number)

    const notes: string[] = []
    const labelIds = new Set(this.getLabels(projectId).map((l) => l.id))
    for (const label of deleted.labels) {
      if (!labelIds.has(label.id)) notes.push(`without label "${label.name}" (deleted)`)
    }
    let ticket: TicketWithRelations = {
      ...deleted,
      labels: deleted.labels.filter((l) => labelIds.has(l.id)),
    }
    if (ticket.sprintId && !this.getSprints(projectId).some((s) => s.id === ticket.sprintId)) {
      notes.push(`without its sprint${ticket.sprint ? ` "${ticket.sprint.name}"` : ''} (deleted)`)
      ticket = { ...ticket, sprintId: null, sprint: null }
    }
    const columns = this.getColumns(projectId)
    if (columns.length > 0 && !columns.some((c) => c.id === ticket.columnId)) {
      notes.push(`in "${columns[0].name}" (its column was deleted)`)
      ticket = { ...ticket, columnId: columns[0].id }
    }
    if (ticket.parentId && !tickets.some((t) => t.id === ticket.parentId)) {
      notes.push('without its parent (deleted)')
      ticket = { ...ticket, parentId: null }
    }

    tickets.push(ticket)
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))
    return { ticket: this.reviveTicketDates(ticket), notes }
  }

  syncTickets(projectId: string, tickets: TicketWithRelations[]): void {
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))
  }

  // Helper to revive date strings to Date objects
  private reviveTicketDates(ticket: TicketWithRelations): TicketWithRelations {
    return {
      ...ticket,
      startDate: ticket.startDate ? new Date(ticket.startDate) : null,
      dueDate: ticket.dueDate ? new Date(ticket.dueDate) : null,
      createdAt: new Date(ticket.createdAt),
      updatedAt: new Date(ticket.updatedAt),
      sprint: ticket.sprint
        ? {
            ...ticket.sprint,
            startDate: ticket.sprint.startDate ? new Date(ticket.sprint.startDate) : null,
            endDate: ticket.sprint.endDate ? new Date(ticket.sprint.endDate) : null,
          }
        : null,
      carriedFromSprint: ticket.carriedFromSprint
        ? {
            ...ticket.carriedFromSprint,
            startDate: ticket.carriedFromSprint.startDate
              ? new Date(ticket.carriedFromSprint.startDate)
              : null,
            endDate: ticket.carriedFromSprint.endDate
              ? new Date(ticket.carriedFromSprint.endDate)
              : null,
          }
        : null,
    }
  }

  // ============================================================================
  // Comments
  // ============================================================================

  getComments(projectId: string, ticketId: string): DemoComment[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.comments(projectId, ticketId))
    if (!data) return []
    const comments: DemoComment[] = JSON.parse(data)
    return comments.map((c) => ({
      ...c,
      createdAt: new Date(c.createdAt),
      updatedAt: new Date(c.updatedAt),
    }))
  }

  createComment(projectId: string, ticketId: string, data: { content: string }): DemoComment {
    const comments = this.getComments(projectId, ticketId)
    const newComment: DemoComment = {
      id: uniqueDemoId('demo-comment', comments),
      content: data.content,
      ticketId,
      authorId: DEMO_USER.id,
      author: DEMO_USER_SUMMARY,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    comments.push(newComment)
    localStorage.setItem(KEYS.comments(projectId, ticketId), JSON.stringify(comments))
    return newComment
  }

  updateComment(
    projectId: string,
    ticketId: string,
    commentId: string,
    data: { content: string },
  ): DemoComment | null {
    const comments = this.getComments(projectId, ticketId)
    const index = comments.findIndex((c) => c.id === commentId)
    if (index === -1) return null
    comments[index] = { ...comments[index], content: data.content, updatedAt: new Date() }
    localStorage.setItem(KEYS.comments(projectId, ticketId), JSON.stringify(comments))
    return comments[index]
  }

  deleteComment(projectId: string, ticketId: string, commentId: string): void {
    const comments = this.getComments(projectId, ticketId).filter((c) => c.id !== commentId)
    localStorage.setItem(KEYS.comments(projectId, ticketId), JSON.stringify(comments))
  }

  // ============================================================================
  // Ticket Links
  // ============================================================================

  getTicketLinks(projectId: string, ticketId: string): DemoTicketLink[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.ticketLinks(projectId))
    if (!data) return []
    const links: DemoTicketLink[] = JSON.parse(data)
    return links.filter((l) => l.sourceTicketId === ticketId || l.targetTicketId === ticketId)
  }

  createTicketLink(
    projectId: string,
    data: { sourceTicketId: string; targetTicketId: string; linkType: string },
  ): DemoTicketLink {
    const allLinks = this.getAllTicketLinks(projectId)
    const newLink: DemoTicketLink = {
      id: uniqueDemoId('demo-link', allLinks),
      sourceTicketId: data.sourceTicketId,
      targetTicketId: data.targetTicketId,
      linkType: data.linkType,
    }
    allLinks.push(newLink)
    localStorage.setItem(KEYS.ticketLinks(projectId), JSON.stringify(allLinks))
    return newLink
  }

  deleteTicketLink(projectId: string, linkId: string): void {
    const links = this.getAllTicketLinks(projectId).filter((l) => l.id !== linkId)
    localStorage.setItem(KEYS.ticketLinks(projectId), JSON.stringify(links))
  }

  private getAllTicketLinks(projectId: string): DemoTicketLink[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.ticketLinks(projectId))
    return data ? JSON.parse(data) : []
  }

  // ============================================================================
  // Labels
  // ============================================================================

  getLabels(projectId: string): LabelSummary[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.labels(projectId))
    return data ? JSON.parse(data) : []
  }

  createLabel(projectId: string, data: { name: string; color?: string }): LabelSummary {
    const labels = this.getLabels(projectId)

    // Check for existing label with same name (case-insensitive)
    const existing = labels.find((l) => l.name.toLowerCase() === data.name.toLowerCase())
    if (existing) return existing

    const newLabel: LabelSummary = {
      id: uniqueDemoId('demo-label', labels),
      name: data.name,
      color: data.color ?? this.generateLabelColor(),
    }
    labels.push(newLabel)
    localStorage.setItem(KEYS.labels(projectId), JSON.stringify(labels))

    return newLabel
  }

  updateLabel(
    projectId: string,
    labelId: string,
    data: { name?: string; color?: string },
  ): LabelSummary | null {
    const labels = this.getLabels(projectId)
    const index = labels.findIndex((l) => l.id === labelId)
    if (index === -1) return null

    labels[index] = { ...labels[index], ...data }
    localStorage.setItem(KEYS.labels(projectId), JSON.stringify(labels))

    // Update label in all tickets that use it
    const tickets = this.getTickets(projectId)
    for (const ticket of tickets) {
      const labelIndex = ticket.labels.findIndex((l) => l.id === labelId)
      if (labelIndex !== -1) {
        ticket.labels[labelIndex] = { ...ticket.labels[labelIndex], ...data }
      }
    }
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))

    return labels[index]
  }

  deleteLabel(projectId: string, labelId: string): void {
    const labels = this.getLabels(projectId).filter((l) => l.id !== labelId)
    localStorage.setItem(KEYS.labels(projectId), JSON.stringify(labels))

    // Remove label from all tickets
    const tickets = this.getTickets(projectId)
    for (const ticket of tickets) {
      ticket.labels = ticket.labels.filter((l) => l.id !== labelId)
    }
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))
  }

  private generateLabelColor(): string {
    const colors = [
      '#ef4444',
      '#f59e0b',
      '#22c55e',
      '#3b82f6',
      '#8b5cf6',
      '#ec4899',
      '#14b8a6',
      '#f97316',
    ]
    return colors[Math.floor(Math.random() * colors.length)]
  }

  // ============================================================================
  // Sprints
  // ============================================================================

  getSprints(projectId: string): SprintSummary[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.sprints(projectId))
    if (!data) return []

    const sprints: SprintSummary[] = JSON.parse(data)

    // Seeded sprints, and sprints saved before numbering existed, have no
    // number yet: number them in stored order and persist the result.
    if (sprints.some((s) => s.number == null)) {
      let next = this.peekNextSprintNumber(projectId, sprints)
      for (const sprint of sprints) {
        if (sprint.number == null) {
          sprint.number = next
          next += 1
        }
      }
      localStorage.setItem(KEYS.sprints(projectId), JSON.stringify(sprints))
      localStorage.setItem(KEYS.sprintCounter(projectId), String(next))
    }

    return sprints.map((s) => ({
      ...s,
      startDate: s.startDate ? new Date(s.startDate) : null,
      endDate: s.endDate ? new Date(s.endDate) : null,
    }))
  }

  /** The number the next sprint created in this project will get (not reserved). */
  getNextSprintNumber(projectId: string): number {
    return this.peekNextSprintNumber(projectId, this.getSprints(projectId))
  }

  /**
   * The number the next sprint in this project will get. The stored counter
   * only ever increases, so a deleted sprint's number is never reused.
   */
  private peekNextSprintNumber(projectId: string, sprints: SprintSummary[]): number {
    const stored = Number.parseInt(localStorage.getItem(KEYS.sprintCounter(projectId)) ?? '', 10)
    const highest = sprints.reduce((max, s) => Math.max(max, s.number ?? 0), 0)
    return Math.max(Number.isNaN(stored) ? 1 : stored, highest + 1)
  }

  getActiveSprint(projectId: string): SprintSummary | null {
    const sprints = this.getSprints(projectId)
    return sprints.find((s) => s.status === 'active') || null
  }

  createSprint(
    projectId: string,
    data: {
      name?: string | null
      goal?: string
      startDate?: Date
      endDate?: Date
      budget?: number | null
    },
  ): SprintSummary {
    const sprints = this.getSprints(projectId)
    const number = this.peekNextSprintNumber(projectId, sprints)
    localStorage.setItem(KEYS.sprintCounter(projectId), String(number + 1))

    const newSprint: SprintSummary = {
      id: uniqueDemoId('demo-sprint', sprints),
      name: resolveSprintName(data.name, number),
      number,
      status: 'planning',
      startDate: data.startDate ?? null,
      endDate: data.endDate ?? null,
      goal: data.goal ?? null,
      budget: data.budget ?? null,
    }
    sprints.push(newSprint)
    localStorage.setItem(KEYS.sprints(projectId), JSON.stringify(sprints))

    return newSprint
  }

  updateSprint(
    projectId: string,
    sprintId: string,
    updates: Partial<SprintSummary>,
  ): SprintSummary | null {
    const sprints = this.getSprints(projectId)
    const index = sprints.findIndex((s) => s.id === sprintId)
    if (index === -1) return null

    const current = sprints[index]
    const next = { ...current, ...updates, number: current.number }
    // A cleared name falls back to the default for this sprint's number
    if (updates.name !== undefined && current.number != null) {
      next.name = resolveSprintName(updates.name, current.number)
    }
    sprints[index] = next
    localStorage.setItem(KEYS.sprints(projectId), JSON.stringify(sprints))

    return sprints[index]
  }

  deleteSprint(projectId: string, sprintId: string): void {
    const sprints = this.getSprints(projectId).filter((s) => s.id !== sprintId)
    localStorage.setItem(KEYS.sprints(projectId), JSON.stringify(sprints))

    // Remove sprint from all tickets
    const tickets = this.getTickets(projectId)
    for (const ticket of tickets) {
      if (ticket.sprintId === sprintId) {
        ticket.sprintId = null
        ticket.sprint = null
      }
    }
    localStorage.setItem(KEYS.tickets(projectId), JSON.stringify(tickets))
  }

  // ============================================================================
  // Members (all demo users with varied roles)
  // ============================================================================

  getMembers(projectId: string): DemoMember[] {
    if (!this.isClient) return []
    const data = localStorage.getItem(KEYS.members(projectId))
    // Fallback: the seeded members if there are none in storage
    if (!data) return getDemoMembersForProject(projectId)

    // The person and the role are looked up by id, not read from the row: a
    // row written by an older version may lack them or hold the previous role
    const stored: StoredMember[] = JSON.parse(data)
    return stored.flatMap((member) => toDemoMember(member) ?? [])
  }

  /**
   * @returns the new membership (the existing one when the user already is a
   *   member); null when the demo has no such user
   */
  addMember(projectId: string, data: { userId: string; roleId: string }): DemoMember | null {
    const members = this.getMembers(projectId)
    const existing = members.find((m) => m.userId === data.userId)
    if (existing) return existing

    const member = toDemoMember({ id: uniqueDemoId('demo-member', members), ...data })
    if (!member) return null
    localStorage.setItem(KEYS.members(projectId), JSON.stringify([...members, member]))
    return member
  }

  /** @returns the membership as it is now; null when there is none with this id */
  updateMember(projectId: string, memberId: string, data: { roleId: string }): DemoMember | null {
    const members = this.getMembers(projectId).map((member) =>
      member.id === memberId
        ? (toDemoMember({ ...member, roleId: data.roleId }) ?? member)
        : member,
    )
    localStorage.setItem(KEYS.members(projectId), JSON.stringify(members))
    return members.find((member) => member.id === memberId) ?? null
  }

  removeMember(projectId: string, memberId: string): void {
    const members = this.getMembers(projectId).filter((m) => m.id !== memberId)
    localStorage.setItem(KEYS.members(projectId), JSON.stringify(members))
  }

  // ============================================================================
  // Roles (Owner, Admin, Member) with member counts
  // ============================================================================

  getRoles(projectId: string) {
    if (!this.isClient) return []
    // Always calculate memberCount dynamically from current members
    const members = this.getMembers(projectId)
    const rolesWithCounts = getDemoRolesForProject(projectId).map((role) => ({
      ...role,
      memberCount: members.filter((m) => m.roleId === role.id).length,
    }))
    return rolesWithCounts
  }

  // ============================================================================
  // Users (for admin panel)
  // ============================================================================

  getUsers(): DemoAdminUser[] {
    // Return demo user and team members
    const allUsers = [DEMO_USER, ...DEMO_TEAM_MEMBERS]
    return allUsers.map((user) => ({
      id: user.id,
      username: user.username,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      avatarColor: null,
      isSystemAdmin: user.isSystemAdmin,
      isActive: user.isActive,
      totpEnabled: false,
      hasMcpApiKey: false,
      hasClaudeChat: false,
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: user.id === DEMO_USER.id ? new Date().toISOString() : null,
      _count: { projects: 2 },
    }))
  }

  getUser(userId: string): DemoAdminUser | null {
    const allUsers = [DEMO_USER, ...DEMO_TEAM_MEMBERS]
    const user = allUsers.find((u) => u.id === userId)
    if (!user) return null
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      email: user.email,
      avatar: user.avatar,
      avatarColor: null,
      isSystemAdmin: user.isSystemAdmin,
      isActive: user.isActive,
      totpEnabled: false,
      hasMcpApiKey: false,
      hasClaudeChat: false,
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: user.id === DEMO_USER.id ? new Date().toISOString() : null,
      _count: { projects: 2 },
    }
  }
}

// Type for admin user list
export interface DemoAdminUser {
  id: string
  username: string
  name: string
  email: string
  avatar: string | null
  avatarColor: string | null
  isSystemAdmin: boolean
  isActive: boolean
  totpEnabled: boolean
  hasMcpApiKey: boolean
  hasClaudeChat: boolean
  createdAt: string
  lastLoginAt: string | null
  _count: { projects: number }
}

export interface DemoComment {
  id: string
  content: string
  ticketId: string
  authorId: string
  author: {
    id: string
    name: string
    username: string
    email?: string | null
    avatar: string | null
    avatarColor?: string | null
  }
  createdAt: Date
  updatedAt: Date
}

export interface DemoTicketLink {
  id: string
  sourceTicketId: string
  targetTicketId: string
  linkType: string
}

export const demoStorage = new DemoStorage()
