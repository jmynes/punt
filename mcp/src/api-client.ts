/**
 * API client for PUNT server
 * Uses the MCP API key for authentication and handles all HTTP communication.
 *
 * Credentials are resolved from the user's config directory:
 * - Linux: ~/.config/punt/credentials.json
 * - macOS: ~/Library/Application Support/punt/credentials.json
 * - Windows: %APPDATA%\punt\credentials.json
 *
 * This enables:
 * - Multiple named server profiles (work, local, etc.)
 * - Hot-reloading credentials without restarting
 * - Cross-platform support
 */

import { getCredentialsFilePath, resolveApiKey, resolveApiUrl } from './credentials.js'

interface ApiResponse<T> {
  data?: T
  error?: string
}

/**
 * Narrow a successful API response to extract the data.
 * Use after checking `result.error` to safely access `result.data`.
 */
export function unwrapData<T>(result: ApiResponse<T>): T {
  if (result.data === undefined) {
    throw new Error('Unexpected: API returned success with no data')
  }
  return result.data
}

/**
 * Make an authenticated request to the PUNT API
 */
async function apiRequest<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResponse<T>> {
  const apiKey = resolveApiKey()
  if (!apiKey) {
    const credPath = getCredentialsFilePath()
    return {
      error:
        'MCP credentials not configured. Either:\n' +
        `1. Create credentials file at ${credPath}\n` +
        '2. Set PUNT_API_KEY and PUNT_API_URL environment variables\n' +
        'See "Credentials Configuration" in mcp/README.md for setup instructions',
    }
  }

  const baseUrl = resolveApiUrl()
  const url = `${baseUrl}${path}`

  try {
    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-MCP-API-Key': apiKey,
      },
      body: body ? JSON.stringify(body) : undefined,
    })

    if (!response.ok) {
      const text = await response.text()
      let errorMessage: string
      try {
        const errorJson = JSON.parse(text)
        errorMessage = errorJson.error || errorJson.message || text
      } catch {
        errorMessage = text || `HTTP ${response.status}`
      }
      return { error: errorMessage }
    }

    // Handle empty responses (204 No Content, etc.)
    const text = await response.text()
    if (!text) {
      return { data: undefined as T }
    }

    const data = JSON.parse(text) as T
    return { data }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return { error: `API request failed: ${message}` }
  }
}

// ============================================================================
// Tickets API
// ============================================================================

export interface TicketData {
  id: string
  number: number
  title: string
  description: string | null
  type: string
  priority: string
  storyPoints: number | null
  estimate: string | null
  startDate: string | null
  dueDate: string | null
  resolution: string | null
  resolvedAt: string | null
  environment: string | null
  affectedVersion: string | null
  fixVersion: string | null
  column: { id: string; name: string }
  sprint: { id: string; name: string; status: string } | null
  assignee: { id: string; name: string; email: string | null } | null
  creator: { id: string; name: string } | null
  /** The reporter by name, when their account was deleted since. */
  deletedCreator?: { id: string; name: string | null } | null
  parent: { id: string; number: number; title: string; type: string } | null
  labels: Array<{ id: string; name: string; color: string }>
  project?: { id: string; key: string; name: string }
  _count?: { comments: number; subtasks: number; attachments: number }
}

export async function getTicket(
  projectKey: string,
  ticketNumber: number,
): Promise<ApiResponse<TicketData>> {
  // First get all tickets and find by number (API doesn't have direct get by number)
  const result = await listTickets(projectKey)
  if (result.error) return { error: result.error }
  const ticket = result.data?.find((t) => t.number === ticketNumber)
  if (!ticket) {
    return { error: `Ticket ${projectKey}-${ticketNumber} not found` }
  }
  return { data: ticket }
}

export interface ListTicketsOptions {
  hasAttachments?: boolean
}

export async function listTickets(projectKey: string, options?: ListTicketsOptions) {
  const params = new URLSearchParams()
  if (options?.hasAttachments !== undefined) {
    params.set('hasAttachments', String(options.hasAttachments))
  }
  const query = params.toString()
  const path = `/api/projects/${encodeURIComponent(projectKey)}/tickets${query ? `?${query}` : ''}`
  return apiRequest<TicketData[]>('GET', path)
}

export interface CreateTicketInput {
  title: string
  description?: string | null
  type?: string
  priority?: string
  columnId: string
  assigneeId?: string | null
  reporterId?: string | null
  sprintId?: string | null
  parentId?: string | null
  storyPoints?: number | null
  estimate?: string | null
  startDate?: string | null
  dueDate?: string | null
  resolution?: string | null
  environment?: string | null
  affectedVersion?: string | null
  fixVersion?: string | null
  labelIds?: string[]
}

export async function createTicket(projectKey: string, data: CreateTicketInput) {
  return apiRequest<TicketData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets`,
    data,
  )
}

export interface UpdateTicketInput {
  title?: string
  description?: string | null
  type?: string
  priority?: string
  columnId?: string
  assigneeId?: string | null
  sprintId?: string | null
  parentId?: string | null
  storyPoints?: number | null
  estimate?: string | null
  startDate?: string | null
  dueDate?: string | null
  resolution?: string | null
  environment?: string | null
  affectedVersion?: string | null
  fixVersion?: string | null
  labelIds?: string[]
}

export async function updateTicket(projectKey: string, ticketId: string, data: UpdateTicketInput) {
  return apiRequest<TicketData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}`,
    data,
  )
}

export async function deleteTicket(projectKey: string, ticketId: string) {
  return apiRequest<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}`,
  )
}

export interface MoveTicketToProjectResponse {
  success: boolean
  ticket: TicketData
  sourceProjectId: string
  targetProjectId: string
}

export async function moveTicketToProject(
  projectKey: string,
  ticketId: string,
  targetProjectKey: string,
) {
  return apiRequest<MoveTicketToProjectResponse>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/move`,
    { targetProjectId: targetProjectKey },
  )
}

// ============================================================================
// Projects API
// ============================================================================

export interface ProjectData {
  id: string
  key: string
  name: string
  description: string | null
  color: string
  columns?: Array<{ id: string; name: string; order: number }>
  members?: Array<{ user: { id: string; name: string }; role: { name: string } }>
  /**
   * In the project list: the name of the key's user's role in the project
   * (for a system admin's key "admin" for every project, member or not)
   */
  role?: string
  _count?: { tickets: number; members: number }
}

// Environment branch mapping
export interface EnvironmentBranch {
  id: string
  environment: string
  branchName: string
}

// Repository configuration for a project
export interface RepositoryConfigData {
  projectId: string
  projectKey: string
  projectName: string
  // Project-level settings
  repositoryUrl: string | null
  repositoryProvider: string | null
  localPath: string | null
  defaultBranch: string | null
  branchTemplate: string | null
  agentGuidance: string | null
  monorepoPath: string | null
  environmentBranches: EnvironmentBranch[] | null
  // Effective values (with system defaults)
  effectiveBranchTemplate: string
  effectiveAgentGuidance: string | null
  // System defaults for reference
  systemDefaults: {
    branchTemplate: string
    agentGuidance: string | null
  }
}

export async function listProjects() {
  return apiRequest<ProjectData[]>('GET', '/api/projects')
}

export async function getProject(projectKey: string) {
  return apiRequest<ProjectData>('GET', `/api/projects/${encodeURIComponent(projectKey)}`)
}

export interface CreateProjectInput {
  name: string
  key: string
  description?: string
  color?: string
}

export async function createProject(data: CreateProjectInput) {
  return apiRequest<ProjectData>('POST', '/api/projects', data)
}

export interface UpdateProjectInput {
  name?: string
  description?: string | null
  color?: string
}

export async function updateProject(projectKey: string, data: UpdateProjectInput) {
  return apiRequest<ProjectData>('PATCH', `/api/projects/${encodeURIComponent(projectKey)}`, data)
}

/**
 * What the server needs to confirm a sensitive action: the password of the
 * user the API key belongs to and, if that account has two-factor
 * authentication, a current code. An API key cannot stand in for either.
 */
export interface ConfirmationInput {
  confirmPassword?: string
  totpCode?: string
  isRecoveryCode?: boolean
}

export async function deleteProject(projectKey: string, confirmation: ConfirmationInput = {}) {
  // Always a body, also when nothing was given: the server then answers with
  // what is missing instead of failing to parse the request
  return apiRequest<void>('DELETE', `/api/projects/${encodeURIComponent(projectKey)}`, {
    confirmPassword: confirmation.confirmPassword,
    totpCode: confirmation.totpCode,
    isRecoveryCode: confirmation.isRecoveryCode,
  })
}

// ============================================================================
// Columns API
// ============================================================================

export interface ColumnData {
  id: string
  name: string
  order: number
}

export async function listColumns(projectKey: string) {
  return apiRequest<ColumnData[]>('GET', `/api/projects/${encodeURIComponent(projectKey)}/columns`)
}

export interface CreateColumnInput {
  name: string
  order?: number
}

export async function createColumn(projectKey: string, data: CreateColumnInput) {
  return apiRequest<ColumnData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/columns`,
    data,
  )
}

export interface UpdateColumnInput {
  name?: string
  order?: number
}

export async function updateColumn(projectKey: string, columnId: string, data: UpdateColumnInput) {
  return apiRequest<ColumnData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/columns/${columnId}`,
    data,
  )
}

export async function deleteColumn(
  projectKey: string,
  columnId: string,
  moveTicketsToColumnId: string,
) {
  return apiRequest<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/columns/${columnId}?moveTicketsTo=${moveTicketsToColumnId}`,
  )
}

// ============================================================================
// Sprints API
// ============================================================================

export interface SprintData {
  id: string
  name: string
  /** Permanent per-project sprint number */
  number?: number | null
  status: string
  goal: string | null
  startDate: string | null
  endDate: string | null
  budget: number | null
  tickets?: TicketData[]
}

export async function listSprints(projectKey: string) {
  return apiRequest<SprintData[]>('GET', `/api/projects/${encodeURIComponent(projectKey)}/sprints`)
}

export async function getSprint(projectKey: string, sprintId: string) {
  return apiRequest<SprintData>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints/${sprintId}`,
  )
}

export interface CreateSprintInput {
  /** Omit or leave blank to get the default name "Sprint N" */
  name?: string | null
  goal?: string | null
  startDate?: string | null
  endDate?: string | null
  budget?: number | null
}

export async function createSprint(projectKey: string, data: CreateSprintInput) {
  return apiRequest<SprintData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints`,
    data,
  )
}

export interface UpdateSprintInput {
  name?: string
  goal?: string | null
  startDate?: string | null
  endDate?: string | null
  budget?: number | null
}

export async function updateSprint(projectKey: string, sprintId: string, data: UpdateSprintInput) {
  return apiRequest<SprintData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints/${sprintId}`,
    data,
  )
}

export async function startSprint(
  projectKey: string,
  sprintId: string,
  data?: { startDate?: string; endDate?: string },
) {
  return apiRequest<SprintData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints/${sprintId}/start`,
    data || {},
  )
}

export async function completeSprint(
  projectKey: string,
  sprintId: string,
  data: { action: 'close_to_backlog' | 'close_to_next' | 'close_keep' },
) {
  return apiRequest<SprintData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints/${sprintId}/complete`,
    data,
  )
}

export async function deleteSprint(projectKey: string, sprintId: string) {
  return apiRequest<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/sprints/${sprintId}`,
  )
}

// ============================================================================
// Members API
// ============================================================================

export interface MemberData {
  id: string
  userId: string
  // `email` is only sent to a system admin's key
  user: { id: string; username: string; name: string; email?: string | null }
  role: { id: string; name: string }
}

export async function listMembers(projectKey: string) {
  return apiRequest<MemberData[]>('GET', `/api/projects/${encodeURIComponent(projectKey)}/members`)
}

/**
 * The person is named by `identifier` (their exact username or exact email
 * address: the only way for a key that is not a system admin's) or by `userId`.
 */
export type AddMemberInput = { roleId: string } & ({ userId: string } | { identifier: string })

export async function addMember(projectKey: string, data: AddMemberInput) {
  return apiRequest<MemberData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/members`,
    data,
  )
}

export async function removeMember(projectKey: string, memberId: string) {
  return apiRequest<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/members/${memberId}`,
  )
}

export async function updateMemberRole(projectKey: string, memberId: string, roleId: string) {
  return apiRequest<MemberData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/members/${memberId}`,
    {
      roleId,
    },
  )
}

// ============================================================================
// Labels API
// ============================================================================

export interface LabelData {
  id: string
  name: string
  color: string
}

export async function listLabels(projectKey: string) {
  return apiRequest<LabelData[]>('GET', `/api/projects/${encodeURIComponent(projectKey)}/labels`)
}

export interface CreateLabelInput {
  name: string
  color?: string
}

export async function createLabel(projectKey: string, data: CreateLabelInput) {
  return apiRequest<LabelData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/labels`,
    data,
  )
}

export interface UpdateLabelInput {
  name?: string
  color?: string
}

export async function updateLabel(projectKey: string, labelId: string, data: UpdateLabelInput) {
  return apiRequest<LabelData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/labels/${labelId}`,
    data,
  )
}

export async function deleteLabel(projectKey: string, labelId: string) {
  return apiRequest<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/labels/${labelId}`,
  )
}

// ============================================================================
// Current User API (whoami)
// ============================================================================

export interface MeData {
  id: string
  name: string
  email: string | null
  avatar: string | null
  isSystemAdmin: boolean
}

export async function getMe() {
  return apiRequest<MeData>('GET', '/api/me')
}

// ============================================================================
// Users API
// ============================================================================

export interface UserData {
  id: string
  username: string
  name: string
  email: string | null
  isSystemAdmin: boolean
  isActive?: boolean
  _count?: { projects: number }
}

/** Every account. The server answers a system admin's key only. */
export async function listUsers() {
  return apiRequest<UserData[]>('GET', '/api/admin/users')
}

export interface UserProfileData extends UserData {
  avatar: string | null
  createdAt: string
  projects: Array<{ role: { name: string }; project: { key: string; name: string } }>
}

/** One account's profile. The server answers the account's own key, or a system admin's. */
export async function getUserProfile(username: string) {
  return apiRequest<UserProfileData>('GET', `/api/users/${encodeURIComponent(username)}`)
}

// ============================================================================
// Roles API (for member management)
// ============================================================================

export interface RoleData {
  id: string
  name: string
}

/** The roles of a project, as its members see them. */
export async function listProjectRoles(projectKey: string) {
  return apiRequest<RoleData[]>('GET', `/api/projects/${encodeURIComponent(projectKey)}/roles`)
}

// ============================================================================
// Ticket Activity API
// ============================================================================

/** A user as embedded in activity entries. */
export interface ActivityUserData {
  id: string
  username: string
  name: string
  email?: string | null
  avatar?: string | null
  avatarColor?: string | null
}

/** A change value: a plain or JSON-encoded string, a resolved user (assignee), or null. */
export type ActivityValueData =
  string | ActivityUserData | { id: string; name: string; deleted: true } | null

export interface ActivityChangeData {
  action: string
  field: string | null
  oldValue: ActivityValueData
  newValue: ActivityValueData
}

interface ActivityEntryBase {
  id: string
  user: ActivityUserData | null
  /** Who did this, by name, when their account was deleted since. */
  deletedUser?: { id: string; name: string | null } | null
  /** Set when the entry was made through an agent's API key. */
  agent?: { id: string | null; name: string } | null
  createdAt: string
}

export type ActivityEntryData =
  | (ActivityEntryBase & ActivityChangeData & { type: 'activity' })
  | (ActivityEntryBase & { type: 'activity_group'; changes: ActivityChangeData[] })
  | (ActivityEntryBase & {
      type: 'comment'
      content: string
      isSystemGenerated: boolean
      source: string | null
      isEdited: boolean
    })

export interface TicketActivityData {
  /** Newest first. */
  entries: ActivityEntryData[]
  /** Pass as `cursor` to fetch the next (older) page; null when there is none. */
  nextCursor: string | null
  hasMore: boolean
}

export type ActivityTypeFilter = 'all' | 'activity' | 'comment'

export interface TicketActivityOptions {
  limit?: number
  type?: ActivityTypeFilter
  cursor?: string
}

export async function getTicketActivity(
  projectKey: string,
  ticketId: string,
  options: TicketActivityOptions = {},
) {
  const params = new URLSearchParams()
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  if (options.type !== undefined) params.set('type', options.type)
  if (options.cursor !== undefined) params.set('cursor', options.cursor)
  const query = params.toString()
  return apiRequest<TicketActivityData>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/activity${query ? `?${query}` : ''}`,
  )
}

// ============================================================================
// Comments API
// ============================================================================

export interface CommentData {
  id: string
  content: string
  createdAt: string
  updatedAt: string
  isSystemGenerated: boolean
  source: string | null
  /** Set when the comment was written through an agent's API key. */
  agent?: { id: string | null; name: string } | null
  /** Null once the author's account was deleted: see `deletedAuthor`. */
  author: {
    id: string
    name: string
    email: string | null
    avatar: string | null
  } | null
  /** The author by name, when their account was deleted since. */
  deletedAuthor?: { id: string; name: string | null } | null
}

export interface CreateCommentInput {
  content: string
  isSystemGenerated?: boolean
  source?: string
}

export async function listComments(projectKey: string, ticketId: string) {
  return apiRequest<CommentData[]>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/comments`,
  )
}

export async function createComment(
  projectKey: string,
  ticketId: string,
  data: CreateCommentInput,
) {
  return apiRequest<CommentData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/comments`,
    data,
  )
}

export async function deleteComment(projectKey: string, ticketId: string, commentId: string) {
  return apiRequest<{ success: boolean }>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/comments/${commentId}`,
  )
}

export async function updateComment(
  projectKey: string,
  ticketId: string,
  commentId: string,
  content: string,
) {
  return apiRequest<CommentData>(
    'PATCH',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/comments/${commentId}`,
    { content },
  )
}

// ============================================================================
// Ticket Links API
// ============================================================================

export interface TicketLinkData {
  id: string
  linkType: string
  linkedTicket: {
    id: string
    number: number
    title: string
    type: string
    priority: string
    columnId: string
    resolution: string | null
  }
  direction: 'outward' | 'inward'
}

export async function listTicketLinks(projectKey: string, ticketId: string) {
  return apiRequest<TicketLinkData[]>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/links`,
  )
}

export interface CreateTicketLinkInput {
  targetTicketId: string
  linkType: string
}

export async function createTicketLink(
  projectKey: string,
  ticketId: string,
  data: CreateTicketLinkInput,
) {
  return apiRequest<TicketLinkData>(
    'POST',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/links`,
    data,
  )
}

export async function deleteTicketLink(projectKey: string, ticketId: string, linkId: string) {
  return apiRequest<{ success: boolean }>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/links/${linkId}`,
  )
}

// ============================================================================
// Ticket Search API
// ============================================================================

export async function searchTickets(projectKey: string, query: string) {
  const encodedQuery = encodeURIComponent(query)
  return apiRequest<TicketData[]>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/search?q=${encodedQuery}`,
  )
}

// ============================================================================
// Repository API
// ============================================================================

export async function getRepositoryConfig(projectKey: string) {
  return apiRequest<RepositoryConfigData>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/repository`,
  )
}

// ============================================================================
// Attachments API
// ============================================================================

export interface AttachmentData {
  id: string
  filename: string
  mimeType: string
  size: number
  url: string
  uploaderId: string | null
  createdAt: string
}

export async function listAttachments(projectKey: string, ticketId: string) {
  return apiRequest<AttachmentData[]>(
    'GET',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/attachments`,
  )
}

export async function deleteAttachment(projectKey: string, ticketId: string, attachmentId: string) {
  return apiRequest<{ success: boolean }>(
    'DELETE',
    `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/attachments/${attachmentId}`,
  )
}

/**
 * Upload a file via multipart form data and link it to a ticket.
 * This is a two-step process:
 * 1. Upload the file to /api/upload (returns file metadata)
 * 2. Link the uploaded file to the ticket via the attachments API
 */
export async function uploadAndAttachFile(
  projectKey: string,
  ticketId: string,
  filename: string,
  contentType: string,
  fileBuffer: Buffer,
): Promise<ApiResponse<AttachmentData[]>> {
  const apiKey = resolveApiKey()
  if (!apiKey) {
    const credPath = getCredentialsFilePath()
    return {
      error:
        'MCP credentials not configured. Either:\n' +
        `1. Create credentials file at ${credPath}\n` +
        '2. Set PUNT_API_KEY and PUNT_API_URL environment variables\n' +
        'See "Credentials Configuration" in mcp/README.md for setup instructions',
    }
  }

  const baseUrl = resolveApiUrl()

  try {
    // Step 1: Upload the file via multipart form data
    // Convert Buffer to Uint8Array<ArrayBuffer> for Blob compatibility in strict TypeScript
    const uint8 = new Uint8Array(fileBuffer) as Uint8Array<ArrayBuffer>
    const blob = new Blob([uint8], { type: contentType })
    const formData = new FormData()
    formData.append('files', blob, filename)
    // The project the file belongs to: the server records it, and only that
    // project's members (and their API keys) can open the file afterwards
    formData.append('projectId', projectKey)

    const uploadResponse = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: {
        'X-MCP-API-Key': apiKey,
      },
      body: formData,
    })

    if (!uploadResponse.ok) {
      const text = await uploadResponse.text()
      let errorMessage: string
      try {
        const errorJson = JSON.parse(text)
        errorMessage = errorJson.error || errorJson.message || text
      } catch {
        errorMessage = text || `HTTP ${uploadResponse.status}`
      }
      return { error: errorMessage }
    }

    const uploadResult = (await uploadResponse.json()) as {
      success: boolean
      files: Array<{
        id: string
        filename: string
        originalName: string
        mimetype: string
        size: number
        url: string
        category: string
      }>
    }

    if (!uploadResult.success || !uploadResult.files?.length) {
      return { error: 'Upload succeeded but returned no files' }
    }

    // Step 2: Link the uploaded file to the ticket
    const attachments = uploadResult.files.map((f) => ({
      filename: f.filename,
      originalName: f.originalName,
      mimeType: f.mimetype,
      size: f.size,
      url: f.url,
    }))

    return apiRequest<AttachmentData[]>(
      'POST',
      `/api/projects/${encodeURIComponent(projectKey)}/tickets/${ticketId}/attachments`,
      { attachments },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error'
    return { error: `File upload failed: ${message}` }
  }
}

// ============================================================================
// Upload Config API
// ============================================================================

export interface UploadConfigData {
  allowedTypes: string[]
  maxSizes: {
    image: number
    video: number
    document: number
  }
  maxAttachmentsPerTicket: number
}

export async function getUploadConfig() {
  return apiRequest<UploadConfigData>('GET', '/api/upload')
}
