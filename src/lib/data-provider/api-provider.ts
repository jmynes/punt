/**
 * API Data Provider
 *
 * Implementation of DataProvider that uses the REST API.
 * Used in production mode.
 */

import { apiFetch } from '@/lib/base-path'
import { HttpError } from '@/lib/http-error'
import type { ColumnWithTickets, LabelSummary, SprintSummary, TicketWithRelations } from '@/types'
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
  type CreateTicketsOptions,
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

export class APIDataProvider implements DataProvider {
  readonly tabId: string

  constructor(tabId = '') {
    this.tabId = tabId
  }

  private async fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
    const headers: HeadersInit = {
      'Content-Type': 'application/json',
      ...(this.tabId && { 'X-Tab-Id': this.tabId }),
      ...options?.headers,
    }

    const res = await apiFetch(url, { ...options, headers })
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: `Request failed (${res.status})` }))
      // Carries the status, so a query is not retried after a 4xx
      throw new HttpError(res.status, error.error || `HTTP ${res.status}`)
    }
    return res.json()
  }

  // ============================================================================
  // Projects
  // ============================================================================

  async getProjects(): Promise<ProjectSummary[]> {
    return this.fetchJson('/api/projects')
  }

  async getProject(projectId: string): Promise<ProjectWithDetails | null> {
    try {
      return await this.fetchJson(`/api/projects/${projectId}`)
    } catch {
      return null
    }
  }

  async getProjectDetail(projectKey: string): Promise<ProjectDetail> {
    return this.fetchJson(`/api/projects/${projectKey}`)
  }

  async createProject(data: CreateProjectInput): Promise<ProjectSummary> {
    return this.fetchJson('/api/projects', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateProject(projectId: string, data: UpdateProjectInput): Promise<ProjectSummary> {
    return this.fetchJson(`/api/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteProject(
    projectId: string,
    reauth?: { confirmPassword: string; totpCode?: string; isRecoveryCode?: boolean },
  ): Promise<void> {
    await this.fetchJson(`/api/projects/${projectId}`, {
      method: 'DELETE',
      ...(reauth && { body: JSON.stringify(reauth) }),
    })
  }

  // ============================================================================
  // Columns
  // ============================================================================

  async getColumnsWithTickets(projectId: string): Promise<ColumnWithTickets[]> {
    return this.fetchJson(`/api/projects/${projectId}/columns`)
  }

  // ============================================================================
  // Tickets
  // ============================================================================

  async getTickets(projectId: string): Promise<TicketWithRelations[]> {
    return this.fetchJson(`/api/projects/${projectId}/tickets`)
  }

  async getTicket(projectId: string, ticketId: string): Promise<TicketWithRelations | null> {
    try {
      return await this.fetchJson(`/api/projects/${projectId}/tickets/${ticketId}`)
    } catch {
      return null
    }
  }

  async searchTickets(
    projectId: string,
    params: SearchTicketsParams,
  ): Promise<TicketWithRelations[]> {
    const searchParams = new URLSearchParams({ q: params.query })
    if (params.limit) {
      searchParams.set('limit', String(params.limit))
    }
    return this.fetchJson(`/api/projects/${projectId}/tickets/search?${searchParams.toString()}`)
  }

  async createTicket(projectId: string, data: CreateTicketInput): Promise<TicketWithRelations> {
    return this.fetchJson(`/api/projects/${projectId}/tickets`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  /** POST a batch that the server saves as a whole or refuses as a whole. */
  private async postTicketBatch<T>(url: string, body: unknown): Promise<T> {
    let res: Response
    try {
      res = await apiFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.tabId && { 'X-Tab-Id': this.tabId }),
        },
        body: JSON.stringify(body),
      })
    } catch (error) {
      // No answer at all: the request may be repeated
      throw new TicketBatchError(error instanceof Error ? error.message : 'Request failed')
    }
    if (!res.ok) {
      const error = await res.json().catch(() => ({ error: 'Request failed' }))
      throw new TicketBatchError(
        error.error || `HTTP ${res.status}`,
        typeof error.index === 'number' ? error.index : undefined,
        res.status,
      )
    }
    return res.json()
  }

  async createTickets(
    projectId: string,
    tickets: CreateTicketInput[],
    options: CreateTicketsOptions = {},
  ): Promise<CreatedTickets> {
    const body = await this.postTicketBatch<Partial<CreatedTickets>>(
      `/api/projects/${projectId}/tickets/batch`,
      { tickets, ...(options.dropFormerMembers && { dropFormerMembers: true }) },
    )
    if (!Array.isArray(body.tickets) || body.tickets.length !== tickets.length) {
      throw new TicketBatchError('The server did not answer with the tickets that were sent')
    }
    return { tickets: body.tickets, notes: Array.isArray(body.notes) ? body.notes : [] }
  }

  async updateTicket(
    projectId: string,
    ticketId: string,
    data: UpdateTicketInput,
  ): Promise<TicketWithRelations> {
    return this.fetchJson(`/api/projects/${projectId}/tickets/${ticketId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteTicket(projectId: string, ticketId: string): Promise<DeletedTicketReceipt> {
    const body = await this.fetchJson<{ undoToken?: string | null }>(
      `/api/projects/${projectId}/tickets/${ticketId}`,
      { method: 'DELETE' },
    )
    return { undoToken: typeof body?.undoToken === 'string' ? body.undoToken : null }
  }

  async restoreTickets(projectId: string, undoTokens: string[]): Promise<RestoredTickets> {
    const body = await this.postTicketBatch<Partial<RestoredTickets>>(
      `/api/projects/${projectId}/tickets/restore`,
      { undoTokens },
    )
    if (!Array.isArray(body.tickets) || body.tickets.length !== undoTokens.length) {
      throw new TicketBatchError('The server did not answer with the tickets that were restored')
    }
    return {
      tickets: body.tickets,
      notes: Array.isArray(body.notes) ? body.notes : [],
      // A repeat of a restore that already happened is answered as a success
      alreadyRestored: Array.isArray(body.alreadyRestored) ? body.alreadyRestored : [],
    }
  }

  async moveTicketToProject(
    projectId: string,
    ticketId: string,
    targetProjectId: string,
  ): Promise<MovedTicket> {
    return this.fetchJson(`/api/projects/${projectId}/tickets/${ticketId}/move`, {
      method: 'POST',
      body: JSON.stringify({ targetProjectId }),
    })
  }

  // ============================================================================
  // Labels
  // ============================================================================

  async getLabels(projectId: string): Promise<LabelSummary[]> {
    return this.fetchJson(`/api/projects/${projectId}/labels`)
  }

  async createLabel(projectId: string, data: CreateLabelInput): Promise<LabelSummary> {
    return this.fetchJson(`/api/projects/${projectId}/labels`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateLabel(
    projectId: string,
    labelId: string,
    data: UpdateLabelInput,
  ): Promise<LabelSummary> {
    return this.fetchJson(`/api/projects/${projectId}/labels/${labelId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteLabel(projectId: string, labelId: string): Promise<void> {
    await this.fetchJson(`/api/projects/${projectId}/labels/${labelId}`, {
      method: 'DELETE',
    })
  }

  // ============================================================================
  // Sprints
  // ============================================================================

  async getSprints(projectId: string): Promise<SprintSummary[]> {
    return this.fetchJson(`/api/projects/${projectId}/sprints`)
  }

  async getActiveSprint(projectId: string): Promise<SprintSummary | null> {
    try {
      return await this.fetchJson(`/api/projects/${projectId}/sprints/active`)
    } catch {
      return null
    }
  }

  async getNextSprintNumber(projectId: string): Promise<number> {
    const { number } = await this.fetchJson<{ number: number }>(
      `/api/projects/${projectId}/sprints/next-number`,
    )
    return number
  }

  async createSprint(projectId: string, data: CreateSprintInput): Promise<SprintSummary> {
    return this.fetchJson(`/api/projects/${projectId}/sprints`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateSprint(
    projectId: string,
    sprintId: string,
    data: UpdateSprintInput,
  ): Promise<SprintSummary> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async deleteSprint(projectId: string, sprintId: string): Promise<void> {
    await this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}`, {
      method: 'DELETE',
    })
  }

  async startSprint(
    projectId: string,
    sprintId: string,
    data: StartSprintInput,
  ): Promise<SprintSummary> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}/start`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async completeSprint(
    projectId: string,
    sprintId: string,
    data: CompleteSprintInput,
  ): Promise<SprintSummary> {
    // Convert DataProvider format to API format
    const actionMap: Record<string, string> = {
      backlog: 'close_to_backlog',
      carryover: 'close_to_next',
      keep: 'close_keep',
    }
    const apiData = {
      action: actionMap[data.incompleteAction] ?? 'close_to_backlog',
      targetSprintId: data.carryOverToSprintId ?? undefined,
    }
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}/complete`, {
      method: 'POST',
      body: JSON.stringify(apiData),
    })
  }

  async extendSprint(
    projectId: string,
    sprintId: string,
    data: ExtendSprintInput,
  ): Promise<SprintSummary> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}/extend`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async reopenSprint(projectId: string, sprintId: string): Promise<SprintSummary> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}/reopen`, {
      method: 'POST',
      body: JSON.stringify({}),
    })
  }

  async getSprintSettings(projectId: string): Promise<SprintSettings> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/settings`)
  }

  async updateSprintSettings(
    projectId: string,
    data: Partial<SprintSettings>,
  ): Promise<SprintSettings> {
    return this.fetchJson(`/api/projects/${projectId}/sprints/settings`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  // ============================================================================
  // Burndown
  // ============================================================================

  async getBurndownData(
    projectId: string,
    sprintId: string,
    unit: BurndownUnit = 'points',
  ): Promise<BurndownData> {
    const params = unit === 'tickets' ? '?unit=tickets' : ''
    return this.fetchJson(`/api/projects/${projectId}/sprints/${sprintId}/burndown${params}`)
  }

  // ============================================================================
  // Members
  // ============================================================================

  async getProjectMembers(projectId: string): Promise<UserSummary[]> {
    const members = await this.fetchJson<Array<{ user: UserSummary }>>(
      `/api/projects/${projectId}/members`,
    )
    return members.map((m) => m.user)
  }

  async addMember(projectId: string, data: AddMemberInput): Promise<MembershipResult> {
    return this.fetchJson(`/api/projects/${projectId}/members`, {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  async updateMember(
    projectId: string,
    memberId: string,
    data: UpdateMemberInput,
  ): Promise<MembershipResult> {
    return this.fetchJson(`/api/projects/${projectId}/members/${memberId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    })
  }

  async removeMember(projectId: string, memberId: string): Promise<void> {
    await this.fetchJson(`/api/projects/${projectId}/members/${memberId}`, { method: 'DELETE' })
  }

  // ============================================================================
  // Users
  // ============================================================================

  async getUserProfile(username: string): Promise<UserProfile> {
    return this.fetchJson(`/api/users/${username}`)
  }

  async getAvailableProjects(username: string): Promise<AvailableProject[]> {
    return this.fetchJson(`/api/admin/users/${username}/available-projects`)
  }

  async getTwoFactorStatus(): Promise<TwoFactorStatus> {
    return this.fetchJson('/api/me/2fa/status')
  }

  // ============================================================================
  // Uploads
  // ============================================================================

  async getUploadConfig(): Promise<UploadConfig> {
    return this.fetchJson('/api/upload')
  }

  // ============================================================================
  // Dashboard
  // ============================================================================

  async getDashboardStats(): Promise<DashboardStats> {
    return this.fetchJson('/api/dashboard/stats')
  }

  // ============================================================================
  // Branding
  // ============================================================================

  async getBranding(): Promise<BrandingSettings> {
    return this.fetchJson('/api/branding')
  }
}
