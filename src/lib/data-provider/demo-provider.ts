/**
 * Demo Data Provider
 *
 * Implementation of DataProvider that uses localStorage.
 * Used in demo mode for a fully client-side experience.
 */

import { HttpError } from '@/lib/http-error'
import { effectiveTicketChanges } from '@/lib/ticket-coupling'
import { applyPlacements } from '@/lib/ticket-order'
import { rankAboveOf, restoredRankPlacements } from '@/lib/ticket-restore-rank'
import type { ColumnWithTickets, LabelSummary, SprintSummary, TicketWithRelations } from '@/types'
import { DEMO_TEAM_MEMBERS, DEMO_USER } from '../demo/demo-config'
import { DEMO_TEAM_SUMMARIES, DEMO_UPLOAD_CONFIG, DEMO_USER_SUMMARY } from '../demo/demo-data'
import { demoStorage } from '../demo/demo-storage'
import {
  type AddMemberInput,
  type AvailableProject,
  type BrandingSettings,
  type BurndownData,
  type BurndownUnit,
  type CompleteSprintInput,
  type CreatedTickets,
  type CreateLabelInput,
  type CreateProjectInput,
  type CreateSprintInput,
  type CreateTicketInput,
  type DashboardStats,
  type DataProvider,
  type DeletedTicketReceipt,
  type ExtendSprintInput,
  type MembershipResult,
  type MovedTicket,
  type ProjectDetail,
  type ProjectSummary,
  type ProjectWithDetails,
  type RestoredTickets,
  type SearchTicketsParams,
  type SprintSettings,
  type StartSprintInput,
  TicketBatchError,
  type TwoFactorStatus,
  type UpdateLabelInput,
  type UpdateMemberInput,
  type UpdateProjectInput,
  type UpdateSprintInput,
  type UpdateTicketInput,
  type UploadConfig,
  type UserProfile,
  type UserSummary,
} from './types'

export class DemoDataProvider implements DataProvider {
  /** Deleted tickets by the undo token their delete answered with */
  private readonly deletedTickets = new Map<
    string,
    { projectId: string; ticket: TicketWithRelations; rankAboveId: string | null }
  >()
  private undoTokenCount = 0

  constructor() {
    // Ensure demo storage is initialized
    demoStorage.initialize()
  }

  // ============================================================================
  // Projects
  // ============================================================================

  async getProjects(): Promise<ProjectSummary[]> {
    return demoStorage.getProjects()
  }

  async getProject(projectId: string): Promise<ProjectWithDetails | null> {
    const project = demoStorage.getProject(projectId)
    if (!project) return null
    return {
      ...project,
      role: 'owner',
    }
  }

  async getProjectDetail(projectKey: string): Promise<ProjectDetail> {
    const project = this.requireProject(projectKey)

    // The project's own choice, as saved by the settings page; the demo's
    // system setting shows the button
    const showAddColumnButton = project.showAddColumnButton ?? null
    const now = new Date().toISOString()
    return {
      id: project.id,
      name: project.name,
      key: project.key,
      color: project.color,
      description: project.description ?? null,
      role: 'owner',
      showAddColumnButton,
      effectiveShowAddColumnButton: showAddColumnButton ?? true,
      createdAt: now,
      updatedAt: now,
      _count: {
        tickets: demoStorage.getTickets(project.id).length,
        members: demoStorage.getMembers(project.id).length,
      },
    }
  }

  /** A project by key, as pages name it (keys are uppercase), or by id */
  private requireProject(keyOrId: string) {
    const key = keyOrId.toUpperCase()
    const stored: Array<ProjectSummary & { showAddColumnButton?: boolean | null }> =
      demoStorage.getProjects()
    const project =
      stored.find((candidate) => candidate.key === key) ??
      stored.find((candidate) => candidate.id === keyOrId)
    if (!project) throw new HttpError(404, 'Project not found')
    return project
  }

  async createProject(data: CreateProjectInput): Promise<ProjectSummary> {
    return demoStorage.createProject(data)
  }

  async updateProject(projectId: string, data: UpdateProjectInput): Promise<ProjectSummary> {
    const updated = demoStorage.updateProject(projectId, data)
    if (!updated) throw new Error('Project not found')
    return updated
  }

  async deleteProject(
    projectId: string,
    _reauth?: { confirmPassword: string; totpCode?: string; isRecoveryCode?: boolean },
  ): Promise<void> {
    demoStorage.deleteProject(projectId)
  }

  // ============================================================================
  // Columns
  // ============================================================================

  async getColumnsWithTickets(projectId: string): Promise<ColumnWithTickets[]> {
    return demoStorage.getColumnsWithTickets(projectId)
  }

  // ============================================================================
  // Tickets
  // ============================================================================

  async getTickets(projectId: string): Promise<TicketWithRelations[]> {
    return demoStorage.getTickets(projectId)
  }

  async getTicket(projectId: string, ticketId: string): Promise<TicketWithRelations | null> {
    return demoStorage.getTicket(projectId, ticketId)
  }

  async searchTickets(
    projectId: string,
    params: SearchTicketsParams,
  ): Promise<TicketWithRelations[]> {
    const query = params.query.trim()
    const limit = params.limit ?? 20

    if (!query) return []

    const allTickets = demoStorage.getTickets(projectId)
    const queryLower = query.toLowerCase()

    // Check if query matches a ticket number
    const project = demoStorage.getProjects().find((p) => p.id === projectId)
    let ticketNumber: number | null = null
    if (project) {
      const keyPattern = new RegExp(`^${project.key}-(\\d+)$`, 'i')
      const keyMatch = query.match(keyPattern)
      if (keyMatch) {
        ticketNumber = Number.parseInt(keyMatch[1], 10)
      } else if (/^\d+$/.test(query)) {
        ticketNumber = Number.parseInt(query, 10)
      }
    }

    // Filter tickets that match the query
    const matchingTickets = allTickets.filter((ticket) => {
      if (ticketNumber !== null && ticket.number === ticketNumber) return true
      if (ticket.title.toLowerCase().includes(queryLower)) return true
      if (ticket.description?.toLowerCase().includes(queryLower)) return true
      return false
    })

    // Sort by relevance: exact key match first, then title, then description
    matchingTickets.sort((a, b) => {
      const aIsExactKey = ticketNumber !== null && a.number === ticketNumber
      const bIsExactKey = ticketNumber !== null && b.number === ticketNumber
      if (aIsExactKey && !bIsExactKey) return -1
      if (!aIsExactKey && bIsExactKey) return 1

      const aTitleMatch = a.title.toLowerCase().includes(queryLower)
      const bTitleMatch = b.title.toLowerCase().includes(queryLower)
      if (aTitleMatch && !bTitleMatch) return -1
      if (!aTitleMatch && bTitleMatch) return 1

      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    })

    return matchingTickets.slice(0, limit)
  }

  async createTicket(projectId: string, data: CreateTicketInput): Promise<TicketWithRelations> {
    // Get labels if labelIds provided
    const labels = data.labelIds
      ? demoStorage.getLabels(projectId).filter((l) => data.labelIds?.includes(l.id))
      : []

    // Get sprint if sprintId provided
    const sprint = data.sprintId
      ? demoStorage.getSprints(projectId).find((s) => s.id === data.sprintId) || null
      : null

    // Get assignee if assigneeId provided
    const assignee = data.assigneeId
      ? [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES].find((u) => u.id === data.assigneeId) || null
      : null

    // Get reporter/creator if reporterId provided, default to demo user
    const allUsers = [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES]
    const creator = data.reporterId
      ? allUsers.find((u) => u.id === data.reporterId) || DEMO_USER_SUMMARY
      : DEMO_USER_SUMMARY

    // Watchers arrive as ids. Files are not kept: demo mode has no server to
    // store them on (an attachment added to a demo ticket is not kept either).
    const { watcherIds, attachments: _files, ...ticketData } = data
    const watchers = watcherIds ? allUsers.filter((u) => watcherIds.includes(u.id)) : undefined

    return demoStorage.createTicket(projectId, data.columnId, {
      ...ticketData,
      labels,
      sprint,
      assignee,
      creator,
      ...(watchers ? { watchers } : {}),
    })
  }

  async createTickets(projectId: string, tickets: CreateTicketInput[]): Promise<CreatedTickets> {
    const created: TicketWithRelations[] = []
    for (const data of tickets) {
      created.push(await this.createTicket(projectId, data))
    }
    // Nobody leaves a demo project: there is never anyone to leave out
    return { tickets: created, notes: [] }
  }

  async updateTicket(
    projectId: string,
    ticketId: string,
    data: UpdateTicketInput,
  ): Promise<TicketWithRelations> {
    const stored = demoStorage.getTicket(projectId, ticketId)
    if (!stored) throw new Error('Ticket not found')

    // The fields of the ticket. Where it goes (`columnId`, a neighbour, a
    // rank) is not one of them: that is a placement, applied below by the
    // rule the server uses. `reporterId` and `resolvedAt` are converted.
    const {
      reporterId: _reporterId,
      resolvedAt: rawResolvedAt,
      columnId,
      order,
      beforeTicketId,
      afterTicketId,
      ...restData
    } = data
    const updates: Partial<TicketWithRelations> = { ...restData }

    // Handle resolvedAt: convert string to Date if needed
    if (rawResolvedAt !== undefined) {
      updates.resolvedAt = rawResolvedAt ? new Date(rawResolvedAt) : null
    }

    // Handle labels
    if (data.labelIds !== undefined) {
      updates.labels = demoStorage.getLabels(projectId).filter((l) => data.labelIds?.includes(l.id))
    }

    // Handle sprint
    if (data.sprintId !== undefined) {
      updates.sprint = data.sprintId
        ? demoStorage.getSprints(projectId).find((s) => s.id === data.sprintId) || null
        : null
    }

    // Handle assignee
    if (data.assigneeId !== undefined) {
      updates.assignee = data.assigneeId
        ? [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES].find((u) => u.id === data.assigneeId) || null
        : null
    }

    // Handle reporter/creator (API uses reporterId, internal uses creatorId)
    if (data.reporterId !== undefined && data.reporterId !== null) {
      const allUsers = [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES]
      updates.creatorId = data.reporterId
      updates.creator = allUsers.find((u) => u.id === data.reporterId) || DEMO_USER_SUMMARY
    }

    // Resolution and status go together, as on the server: coupled against
    // the ticket as it is stored (a column the ticket is in already is no move)
    const coupled = effectiveTicketChanges(
      stored,
      columnId !== undefined && columnId !== stored.columnId ? { ...updates, columnId } : updates,
      demoStorage.getColumnsWithTickets(projectId),
    )
    const { columnId: toColumnId, ...fields } = coupled
    if (!demoStorage.updateTicket(projectId, ticketId, fields)) throw new Error('Ticket not found')

    // Where the ticket goes: next to the given ticket or at the given rank,
    // and into another column at its bottom unless told where. Every ticket
    // the move passes gets its rank from the shared rule, so none is shared.
    const placed =
      beforeTicketId !== undefined || afterTicketId !== undefined || order !== undefined
    if (toColumnId !== undefined || placed) {
      const tickets = demoStorage.getTickets(projectId)
      const was = new Map(tickets.map((t) => [t.id, t]))
      const ranked = applyPlacements(tickets, [
        { ticketIds: [ticketId], columnId: toColumnId, beforeTicketId, afterTicketId, rank: order },
      ])
      for (const place of ranked) {
        const before = was.get(place.id)
        if (before?.order !== place.order || before?.columnId !== place.columnId) {
          demoStorage.setTicketPlace(projectId, place.id, place)
        }
      }
    }

    const updated = demoStorage.getTicket(projectId, ticketId)
    if (!updated) throw new Error('Ticket not found')
    return updated
  }

  async deleteTicket(projectId: string, ticketId: string): Promise<DeletedTicketReceipt> {
    const before = demoStorage.getTickets(projectId)
    const deleted = demoStorage.deleteTicket(projectId, ticketId)
    if (!deleted) return { undoToken: null }
    // The demo's undo token is a claim ticket for the deleted ticket, kept
    // here for as long as the page lives (like the undo stack itself)
    const undoToken = `demo-undo-${++this.undoTokenCount}`
    this.deletedTickets.set(undoToken, {
      projectId,
      ticket: deleted,
      // Where it sat: the restored ticket goes back below this one
      rankAboveId: rankAboveOf(deleted, before),
    })
    return { undoToken }
  }

  async restoreTickets(projectId: string, undoTokens: string[]): Promise<RestoredTickets> {
    // All or nothing, like the server: check every token before restoring any
    const deleted = undoTokens.map((token) => {
      const entry = this.deletedTickets.get(token)
      if (!entry || entry.projectId !== projectId) {
        throw new TicketBatchError('This undo is not valid', undefined, 400)
      }
      return entry
    })
    const existing = demoStorage.getTickets(projectId)
    const projectKey = demoStorage.getProject(projectId)?.key
    for (const { ticket } of deleted) {
      if (existing.some((t) => t.id === ticket.id || t.number === ticket.number)) {
        const key = projectKey ? `${projectKey}-${ticket.number}` : `Ticket ${ticket.number}`
        throw new TicketBatchError(
          `${key} cannot be restored: its number is in use or the ticket still exists`,
          undefined,
          409,
        )
      }
    }

    const restored: RestoredTickets = { tickets: [], notes: [], alreadyRestored: [] }
    for (const { ticket } of deleted) {
      const { ticket: saved, notes } = demoStorage.restoreTicket(projectId, ticket)
      restored.tickets.push(saved)
      if (notes.length > 0) {
        const key = projectKey ? `${projectKey}-${saved.number}` : `Ticket ${saved.number}`
        restored.notes.push({ ticketId: saved.id, key, notes })
      }
    }
    for (const token of undoTokens) this.deletedTickets.delete(token)

    // Positions, by the same rule as the server: when tickets were placed in
    // the meantime, a restored ticket goes back below the ticket it was below
    const rankAbove = new Map(deleted.map((entry) => [entry.ticket.id, entry.rankAboveId]))
    const tickets = demoStorage.getTickets(projectId)
    const placements = restoredRankPlacements(
      tickets.filter((t) => !rankAbove.has(t.id)),
      tickets
        .filter((t) => rankAbove.has(t.id))
        .map((t) => ({ ...t, rankAboveId: rankAbove.get(t.id) })),
    )
    if (placements.length > 0) {
      const was = new Map(tickets.map((t) => [t.id, t.order]))
      for (const { id, columnId, order } of applyPlacements(tickets, placements)) {
        // A place, not an edit: a ticket the restored one moved past keeps its `updatedAt`
        if (was.get(id) !== order) demoStorage.setTicketPlace(projectId, id, { columnId, order })
      }
      const placed = new Map(demoStorage.getTickets(projectId).map((t) => [t.id, t]))
      restored.tickets = restored.tickets.map((t) => placed.get(t.id) ?? t)
    }
    return restored
  }

  async moveTicketToProject(
    projectId: string,
    ticketId: string,
    targetProjectId: string,
  ): Promise<MovedTicket> {
    const source = this.requireProject(projectId)
    const target = this.requireProject(targetProjectId)
    if (source.id === target.id) {
      throw new HttpError(400, 'Cannot move ticket to the same project')
    }
    if (demoStorage.getColumns(target.id).length === 0) {
      throw new HttpError(400, 'Target project has no columns')
    }
    const ticket = demoStorage.moveTicketToProject(source.id, ticketId, target.id)
    if (!ticket) throw new HttpError(404, 'Ticket not found')
    return { ticket, sourceProjectId: source.id, targetProjectId: target.id }
  }

  // ============================================================================
  // Labels
  // ============================================================================

  async getLabels(projectId: string): Promise<LabelSummary[]> {
    return demoStorage.getLabels(projectId)
  }

  async createLabel(projectId: string, data: CreateLabelInput): Promise<LabelSummary> {
    return demoStorage.createLabel(projectId, data)
  }

  async updateLabel(
    projectId: string,
    labelId: string,
    data: UpdateLabelInput,
  ): Promise<LabelSummary> {
    const updated = demoStorage.updateLabel(projectId, labelId, data)
    if (!updated) throw new Error('Label not found')
    return updated
  }

  async deleteLabel(projectId: string, labelId: string): Promise<void> {
    demoStorage.deleteLabel(projectId, labelId)
  }

  // ============================================================================
  // Sprints
  // ============================================================================

  async getSprints(projectId: string): Promise<SprintSummary[]> {
    return demoStorage.getSprints(projectId)
  }

  async getActiveSprint(projectId: string): Promise<SprintSummary | null> {
    return demoStorage.getActiveSprint(projectId)
  }

  async getNextSprintNumber(projectId: string): Promise<number> {
    return demoStorage.getNextSprintNumber(projectId)
  }

  async createSprint(projectId: string, data: CreateSprintInput): Promise<SprintSummary> {
    return demoStorage.createSprint(projectId, data)
  }

  async updateSprint(
    projectId: string,
    sprintId: string,
    data: UpdateSprintInput,
  ): Promise<SprintSummary> {
    const updated = demoStorage.updateSprint(projectId, sprintId, data)
    if (!updated) throw new Error('Sprint not found')
    return updated
  }

  async deleteSprint(projectId: string, sprintId: string): Promise<void> {
    demoStorage.deleteSprint(projectId, sprintId)
  }

  async startSprint(
    projectId: string,
    sprintId: string,
    data: StartSprintInput,
  ): Promise<SprintSummary> {
    const sprint = demoStorage.getSprints(projectId).find((s) => s.id === sprintId)
    if (!sprint) throw new Error('Sprint not found')

    // Set dates if provided
    const startDate = data.startDate || new Date()
    const endDate = data.endDate || new Date(startDate.getTime() + 14 * 24 * 60 * 60 * 1000) // 2 weeks default

    const updated = demoStorage.updateSprint(projectId, sprintId, {
      status: 'active',
      startDate,
      endDate,
    })
    if (!updated) throw new Error('Sprint not found')
    return updated
  }

  async completeSprint(
    projectId: string,
    sprintId: string,
    data: CompleteSprintInput,
  ): Promise<SprintSummary> {
    const sprint = demoStorage.getSprints(projectId).find((s) => s.id === sprintId)
    if (!sprint) throw new Error('Sprint not found')

    // Handle incomplete tickets based on action
    const tickets = demoStorage.getTickets(projectId)
    const sprintTickets = tickets.filter((t) => t.sprintId === sprintId)
    const doneColumns = ['Done', 'Completed']

    // Track ticket disposition for the result
    const ticketDisposition = {
      completed: [] as string[],
      movedToBacklog: [] as string[],
      carriedOver: [] as string[],
    }

    for (const ticket of sprintTickets) {
      const column = demoStorage.getColumns(projectId).find((c) => c.id === ticket.columnId)
      const isComplete = column && doneColumns.includes(column.name)

      if (isComplete) {
        ticketDisposition.completed.push(ticket.id)
      } else if (data.incompleteAction === 'backlog') {
        demoStorage.updateTicket(projectId, ticket.id, {
          sprintId: null,
          sprint: null,
        })
        ticketDisposition.movedToBacklog.push(ticket.id)
      } else if (data.incompleteAction === 'carryover' && data.carryOverToSprintId) {
        const newSprint = demoStorage
          .getSprints(projectId)
          .find((s) => s.id === data.carryOverToSprintId)
        demoStorage.updateTicket(projectId, ticket.id, {
          sprintId: data.carryOverToSprintId,
          sprint: newSprint || null,
          isCarriedOver: true,
          carriedFromSprintId: sprintId,
          carriedOverCount: (ticket.carriedOverCount || 0) + 1,
        })
        ticketDisposition.carriedOver.push(ticket.id)
      }
      // 'keep' action: leave tickets in completed sprint
    }

    const updated = demoStorage.updateSprint(projectId, sprintId, {
      status: 'completed',
    })
    if (!updated) throw new Error('Sprint not found')

    // Return format compatible with SprintCompletionResult
    // The hook casts this to SprintCompletionResult which expects ticketDisposition
    return {
      ...updated,
      ticketDisposition,
    } as unknown as SprintSummary
  }

  async extendSprint(
    projectId: string,
    sprintId: string,
    data: ExtendSprintInput,
  ): Promise<SprintSummary> {
    const updated = demoStorage.updateSprint(projectId, sprintId, {
      endDate: data.newEndDate,
    })
    if (!updated) throw new Error('Sprint not found')
    return updated
  }

  async reopenSprint(projectId: string, sprintId: string): Promise<SprintSummary> {
    const sprint = demoStorage.getSprints(projectId).find((s) => s.id === sprintId)
    if (!sprint) throw new Error('Sprint not found')

    if (sprint.status !== 'completed') {
      throw new Error('Can only reopen a completed sprint')
    }

    // Check if there's already an active sprint
    const activeSprint = demoStorage.getActiveSprint(projectId)
    if (activeSprint) {
      throw new Error(
        `Another sprint "${activeSprint.name}" is already active. Complete it first before reopening this sprint.`,
      )
    }

    const updated = demoStorage.updateSprint(projectId, sprintId, {
      status: 'active',
    })
    if (!updated) throw new Error('Sprint not found')
    return updated
  }

  async getSprintSettings(_projectId: string): Promise<SprintSettings> {
    // Return default sprint settings for demo mode
    return {
      defaultSprintDuration: 14,
      autoCarryOverIncomplete: true,
      doneColumnIds: [],
      defaultStartTime: '09:00',
      defaultEndTime: '17:00',
      storyPointScale: null,
    }
  }

  async updateSprintSettings(
    _projectId: string,
    data: Partial<SprintSettings>,
  ): Promise<SprintSettings> {
    // In demo mode, just return the merged settings (not persisted)
    return {
      defaultSprintDuration: data.defaultSprintDuration ?? 14,
      autoCarryOverIncomplete: data.autoCarryOverIncomplete ?? false,
      doneColumnIds: data.doneColumnIds ?? [],
      defaultStartTime: data.defaultStartTime ?? '09:00',
      defaultEndTime: data.defaultEndTime ?? '17:00',
      storyPointScale: data.storyPointScale ?? null,
    }
  }

  // ============================================================================
  // Burndown
  // ============================================================================

  async getBurndownData(
    _projectId: string,
    _sprintId: string,
    _unit?: BurndownUnit,
  ): Promise<BurndownData> {
    return {
      sprint: { id: '', name: '', startDate: '', endDate: null, status: '' },
      unit: 'points',
      dataPoints: [],
    }
  }

  // ============================================================================
  // Members
  // ============================================================================

  async getProjectMembers(_projectId: string): Promise<UserSummary[]> {
    return [DEMO_USER_SUMMARY, ...DEMO_TEAM_SUMMARIES]
  }

  async addMember(projectKey: string, data: AddMemberInput): Promise<MembershipResult> {
    const { id: projectId } = this.requireProject(projectKey)
    const wanted = (data.userId ?? data.identifier).toLowerCase()
    const user = [DEMO_USER, ...DEMO_TEAM_MEMBERS].find((u) =>
      data.userId !== undefined
        ? u.id === data.userId
        : u.username.toLowerCase() === wanted || u.email.toLowerCase() === wanted,
    )
    if (!user) throw new HttpError(404, 'User not found')
    this.requireRole(projectId, data.roleId)
    if (demoStorage.getMembers(projectId).some((m) => m.userId === user.id)) {
      throw new HttpError(409, 'User is already a member of this project')
    }
    const member = demoStorage.addMember(projectId, { userId: user.id, roleId: data.roleId })
    if (!member) throw new HttpError(404, 'User not found')
    return member
  }

  async updateMember(
    projectKey: string,
    memberId: string,
    data: UpdateMemberInput,
  ): Promise<MembershipResult> {
    const { id: projectId } = this.requireProject(projectKey)
    const member = this.requireMember(projectId, memberId)
    // Permission overrides have no meaning here: the demo user may do everything
    if (data.roleId === undefined || data.roleId === member.roleId) return member
    this.requireRole(projectId, data.roleId)
    this.requireAnotherOwner(projectId, member)
    return demoStorage.updateMember(projectId, memberId, { roleId: data.roleId }) ?? member
  }

  async removeMember(projectKey: string, memberId: string): Promise<void> {
    const { id: projectId } = this.requireProject(projectKey)
    this.requireAnotherOwner(projectId, this.requireMember(projectId, memberId))
    demoStorage.removeMember(projectId, memberId)
  }

  private requireRole(projectId: string, roleId: string): void {
    if (!demoStorage.getRoles(projectId).some((role) => role.id === roleId)) {
      throw new HttpError(400, 'Invalid role for this project')
    }
  }

  private requireMember(projectId: string, memberId: string) {
    const member = demoStorage.getMembers(projectId).find((m) => m.id === memberId)
    if (!member) throw new HttpError(404, 'Member not found')
    return member
  }

  /** A project keeps an Owner, as on the server. */
  private requireAnotherOwner(
    projectId: string,
    member: { id: string; role: { name: string } },
  ): void {
    if (member.role.name !== 'Owner') return
    const another = demoStorage
      .getMembers(projectId)
      .some((m) => m.id !== member.id && m.role.name === 'Owner')
    if (!another) {
      throw new HttpError(400, 'Cannot remove the last Owner. Transfer ownership first.')
    }
  }

  // ============================================================================
  // Users
  // ============================================================================

  private requireUser(username: string) {
    const wanted = username.toLowerCase()
    const user = [DEMO_USER, ...DEMO_TEAM_MEMBERS].find(
      (candidate) => candidate.username.toLowerCase() === wanted,
    )
    if (!user) throw new HttpError(404, 'User not found')
    return user
  }

  private roleOptions(projectId: string) {
    return demoStorage.getRoles(projectId).map(({ id, name, position }) => ({ id, name, position }))
  }

  async getUserProfile(username: string): Promise<UserProfile> {
    const user = this.requireUser(username)
    const projects = demoStorage
      .getProjects()
      .flatMap((project) =>
        demoStorage
          .getMembers(project.id)
          .filter((member) => member.userId === user.id)
          .map((member) => ({
            id: member.id,
            roleId: member.roleId,
            role: { id: member.role.id, name: member.role.name },
            project: {
              id: project.id,
              name: project.name,
              key: project.key,
              color: project.color,
              roles: this.roleOptions(project.id),
            },
          })),
      )
      .sort((a, b) => a.project.name.localeCompare(b.project.name))

    return {
      id: user.id,
      username: user.username,
      email: user.email,
      name: user.name,
      avatar: user.avatar,
      avatarColor: null,
      isSystemAdmin: user.isSystemAdmin,
      isActive: user.isActive,
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
      projects,
      _count: { projects: projects.length },
      isSelf: user.id === DEMO_USER.id,
      isViewerAdmin: DEMO_USER.isSystemAdmin,
    }
  }

  async getAvailableProjects(username: string): Promise<AvailableProject[]> {
    const user = this.requireUser(username)
    return demoStorage
      .getProjects()
      .filter((project) => !demoStorage.getMembers(project.id).some((m) => m.userId === user.id))
      .map(({ id, name, key, color }) => ({ id, name, key, color, roles: this.roleOptions(id) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** The demo user has no two-factor authentication and cannot set it up. */
  async getTwoFactorStatus(): Promise<TwoFactorStatus> {
    return { enabled: false, recoveryCodesRemaining: 0 }
  }

  // ============================================================================
  // Uploads
  // ============================================================================

  async getUploadConfig(): Promise<UploadConfig> {
    return DEMO_UPLOAD_CONFIG
  }

  // ============================================================================
  // Dashboard
  // ============================================================================

  async getDashboardStats(): Promise<DashboardStats> {
    const projects = demoStorage.getProjects()
    let openTickets = 0
    let inProgress = 0
    let completed = 0

    for (const project of projects) {
      const columns = demoStorage.getColumns(project.id)
      const tickets = demoStorage.getTickets(project.id)

      for (const column of columns) {
        const colName = column.name.toLowerCase()
        const columnTickets = tickets.filter((t) => t.columnId === column.id)

        if (colName === 'done' || colName === 'completed') {
          completed += columnTickets.length
        } else if (colName.includes('progress') || colName === 'in progress') {
          inProgress += columnTickets.length
        } else {
          openTickets += columnTickets.length
        }
      }
    }

    return { openTickets, inProgress, completed }
  }

  // ============================================================================
  // Branding
  // ============================================================================

  async getBranding(): Promise<BrandingSettings> {
    return {
      appName: 'PUNT',
      logoMode: 'default',
      logoUrl: null,
      logoLetter: 'P',
      logoGradientFrom: '#f59e0b',
      logoGradientTo: '#ea580c',
    }
  }
}
