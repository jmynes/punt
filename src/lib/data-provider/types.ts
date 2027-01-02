/**
 * Data Provider Types
 *
 * Defines the interface for data operations that can be fulfilled
 * by either the API (production) or localStorage (demo mode).
 */

import { isRetryableStatus } from '@/lib/http-error'
import type {
  ColumnWithTickets,
  IssueType,
  LabelSummary,
  Permission,
  Priority,
  SprintSummary,
  SprintSystemDefaults,
  TicketWithRelations,
} from '@/types'

// ============================================================================
// Input Types (for create/update operations)
// ============================================================================

export interface CreateProjectInput {
  name: string
  key: string
  color: string
  description?: string
}

export interface UpdateProjectInput {
  name?: string
  key?: string
  color?: string
  description?: string | null
  showAddColumnButton?: boolean | null
}

export interface CreateTicketInput {
  title: string
  description?: string | null
  type?: IssueType
  priority?: Priority
  columnId: string
  assigneeId?: string | null
  reporterId?: string | null
  sprintId?: string | null
  storyPoints?: number | null
  estimate?: string | null
  startDate?: Date | null
  dueDate?: Date | null
  resolution?: string | null
  environment?: string | null
  affectedVersion?: string | null
  fixVersion?: string | null
  labelIds?: string[]
  parentId?: string | null
  watcherIds?: string[]
  /**
   * Files to create the ticket with: uploads, as POST /api/upload answered
   * (`TicketFileInput`). The server attaches them in the transaction that
   * creates the ticket. Only a single create takes them (not `createTickets`).
   */
  attachments?: TicketFileInput[]
}

/**
 * An uploaded file to attach. Only `filename` identifies it to the server,
 * which reads the size and type from the stored file.
 */
export interface TicketFileInput {
  filename: string
  /** The name the user's file had: what the attachment is shown under */
  originalName?: string
  url?: string
  mimeType?: string
}

/** What deleting a ticket answers with. */
export interface DeletedTicketReceipt {
  /**
   * What brings the ticket back (`restoreTickets`): an opaque string the
   * server signed for the user who deleted the ticket. Keep it as it is. Null
   * when the delete cannot be undone.
   */
  undoToken: string | null
}

/** What was left out of a restored ticket, as phrases: `without label "x" (deleted)`. */
export interface TicketRestoreNote {
  ticketId: string
  /** The ticket's key, e.g. PUNT-12 */
  key: string
  notes: string[]
}

/** What a ticket was created without, as phrases: `without its assignee (...)`. */
export type TicketCreateNote = TicketRestoreNote

/** Tickets created with one request (`createTickets`). */
export interface CreatedTickets {
  /** The tickets, in the order they were given */
  tickets: TicketWithRelations[]
  /** One entry for each ticket that was created without something it named */
  notes: TicketCreateNote[]
}

export interface CreateTicketsOptions {
  /**
   * Create a ticket without an assignee or watcher who is not a member of the
   * project (any more), instead of refusing all of the tickets. What was left
   * out is reported in `notes`. For copies of existing tickets (paste).
   */
  dropFormerMembers?: boolean
}

/** Deleted tickets that were brought back. */
export interface RestoredTickets {
  /** The tickets, in the order their tokens were given */
  tickets: TicketWithRelations[]
  /** One entry for each ticket that came back without something it had */
  notes: TicketRestoreNote[]
  /**
   * The ids of tickets this request did not have to restore: an earlier
   * request with the same token already had (its answer was lost, say). They
   * are in `tickets` as they are now.
   */
  alreadyRestored: string[]
}

/**
 * A batch of tickets was not created or restored. Batches are all-or-nothing,
 * so none of its tickets exist. The message comes from the server and can be
 * shown.
 */
export class TicketBatchError extends Error {
  /** Position in the batch of the ticket that was refused, when it was one ticket's fault */
  readonly index?: number
  /** The HTTP status of the answer; undefined when the server did not answer */
  readonly status?: number

  constructor(message: string, index?: number, status?: number) {
    super(message)
    this.name = 'TicketBatchError'
    this.index = index
    this.status = status
  }

  /**
   * Whether repeating the same request could succeed: the server did not
   * answer, failed (5xx), wants the user signed in again (401) or is rate
   * limiting (429), as opposed to refusing the request (any other 4xx).
   */
  get retriable(): boolean {
    return isRetryableStatus(this.status)
  }
}

export interface UpdateTicketInput {
  title?: string
  description?: string | null
  type?: IssueType
  priority?: Priority
  columnId?: string
  /** The ticket's rank in the project; the server shifts the tickets it passes */
  order?: number
  /** Place the ticket directly above this ticket (the server computes positions) */
  beforeTicketId?: string
  /** Place the ticket directly below this ticket (the server computes positions) */
  afterTicketId?: string
  assigneeId?: string | null
  reporterId?: string | null // Maps to creatorId in database
  sprintId?: string | null
  parentId?: string | null
  storyPoints?: number | null
  estimate?: string | null
  startDate?: Date | null
  dueDate?: Date | null
  resolution?: string | null
  // For undo/redo operations - preserve original resolvedAt timestamp
  resolvedAt?: Date | string | null
  environment?: string | null
  affectedVersion?: string | null
  fixVersion?: string | null
  labelIds?: string[]
  /**
   * Undo: the activity tokens of the change this request reverts. The server
   * deletes that change's history entries if the request does revert it.
   */
  activityUndoTokens?: string[]
}

export interface CreateLabelInput {
  name: string
  color?: string
}

export interface UpdateLabelInput {
  name?: string
  color?: string
}

export interface CreateSprintInput {
  /** Blank or omitted: the sprint is named "Sprint N" */
  name?: string | null
  goal?: string
  startDate?: Date
  endDate?: Date
  budget?: number | null
}

export interface UpdateSprintInput {
  name?: string
  goal?: string
  startDate?: Date | null
  endDate?: Date | null
  budget?: number | null
}

export interface StartSprintInput {
  startDate?: Date
  endDate?: Date
}

export interface CompleteSprintInput {
  carryOverToSprintId?: string | null
  incompleteAction: 'backlog' | 'carryover' | 'keep'
}

export interface ExtendSprintInput {
  newEndDate: Date
}

/**
 * A person to add to a project, named by `userId` (picked from a list, or an
 * undo) or by `identifier`: their exact username or exact email address.
 */
export type AddMemberInput = { roleId: string } & (
  | { userId: string; identifier?: never }
  | { identifier: string; userId?: never }
)

export interface UpdateMemberInput {
  roleId?: string
  overrides?: Permission[] | null
}

// ============================================================================
// Output Types (returned from operations)
// ============================================================================

export interface ProjectSummary {
  id: string
  name: string
  key: string
  description?: string | null
  color: string
  role: string
  _count?: { tickets: number }
}

export interface ProjectWithDetails extends ProjectSummary {
  createdAt: Date
  updatedAt: Date
}

/**
 * One project as GET /api/projects/[key] answers: the project, the user's
 * role in it, and its board settings.
 */
export interface ProjectDetail {
  id: string
  name: string
  key: string
  color: string
  description: string | null
  /** The project's own choice for the board's add-column button; null: follow the system setting */
  showAddColumnButton: boolean | null
  /** Whether the button is shown, the system setting taken into account */
  effectiveShowAddColumnButton: boolean
  createdAt: string
  updatedAt: string
  role: string
  _count: { tickets: number; members: number }
}

export interface UserSummary {
  id: string
  username: string
  name: string
  /** Other people's addresses are sent to system admins only */
  email?: string | null
  avatar: string | null
}

export interface MemberSummary {
  id: string
  userId: string
  projectId: string
  role: string
  user: UserSummary
}

/** The membership that adding a member or changing their role answers with. */
export interface MembershipResult {
  /** The id of the membership: what a later change or removal names */
  id: string
  userId: string
  roleId: string
  user: { name: string }
}

/** A ticket after its move to another project: same id, new number. */
export interface MovedTicket {
  ticket: TicketWithRelations
  sourceProjectId: string
  targetProjectId: string
}

/** What may be uploaded, as GET /api/upload answers. */
export interface UploadConfig {
  allowedTypes: string[]
  /** In bytes */
  maxSizes: {
    image: number
    video: number
    document: number
  }
  maxAttachmentsPerTicket: number
}

/** The current user's two-factor state, as GET /api/me/2fa/status answers. */
export interface TwoFactorStatus {
  enabled: boolean
  recoveryCodesRemaining: number
}

export interface ProjectRoleOption {
  id: string
  name: string
  position: number
}

/** One project of a user, on that user's page. */
export interface UserMembership {
  id: string
  roleId: string
  role: { id: string; name: string }
  project: {
    id: string
    name: string
    key: string
    color: string | null
    /** The roles to choose from; only sent to system admins */
    roles?: ProjectRoleOption[]
  }
}

/** A user's page, as GET /api/users/[username] answers. */
export interface UserProfile {
  id: string
  username: string
  email: string | null
  name: string
  avatar: string | null
  avatarColor: string | null
  isSystemAdmin: boolean
  isActive: boolean
  createdAt: string
  updatedAt: string
  projects: UserMembership[]
  _count: {
    projects: number
  }
  isSelf: boolean
  isViewerAdmin: boolean
}

/** A project a user can be added to. */
export interface AvailableProject {
  id: string
  name: string
  key: string
  color: string | null
  roles: ProjectRoleOption[]
}

export interface RoleSummary {
  id: string
  name: string
  description?: string | null
  isDefault: boolean
  permissions: string[]
}

export interface DashboardStats {
  openTickets: number
  inProgress: number
  completed: number
}

export interface BrandingSettings {
  appName: string
  logoMode: 'default' | 'letter' | 'custom'
  logoUrl: string | null
  logoLetter: string
  logoGradientFrom: string
  logoGradientTo: string
}

export interface SprintSettings {
  defaultSprintDuration: number
  autoCarryOverIncomplete: boolean
  doneColumnIds: string[]
  defaultStartTime: string // HH:mm format (e.g., "09:00")
  defaultEndTime: string // HH:mm format (e.g., "17:00")
  storyPointScale: string | null // "sequential", "fibonacci", or null (use global default)
  systemDefaults?: SprintSystemDefaults // What "use the global default" resolves to
}

// ============================================================================
// Burndown Types
// ============================================================================

export interface BurndownDataPoint {
  date: string
  day: number
  ideal: number
  remaining: number
  scope: number
  completed: number
}

export type BurndownUnit = 'points' | 'tickets'

export interface BurndownData {
  sprint: {
    id: string
    name: string
    startDate: string
    endDate: string | null
    status: string
  }
  unit: BurndownUnit
  dataPoints: BurndownDataPoint[]
}

// ============================================================================
// Data Provider Interface
// ============================================================================

export interface SearchTicketsParams {
  query: string
  limit?: number
}

export interface DataProvider {
  // Projects
  getProjects(): Promise<ProjectSummary[]>
  getProject(projectId: string): Promise<ProjectWithDetails | null>
  /**
   * One project with its board settings, by key (or id). Throws `HttpError`
   * with the status when there is no such project or it may not be read.
   */
  getProjectDetail(projectKey: string): Promise<ProjectDetail>
  createProject(data: CreateProjectInput): Promise<ProjectSummary>
  updateProject(projectId: string, data: UpdateProjectInput): Promise<ProjectSummary>
  deleteProject(
    projectId: string,
    reauth?: { confirmPassword: string; totpCode?: string; isRecoveryCode?: boolean },
  ): Promise<void>

  // Columns
  getColumnsWithTickets(projectId: string): Promise<ColumnWithTickets[]>

  // Tickets
  getTickets(projectId: string): Promise<TicketWithRelations[]>
  getTicket(projectId: string, ticketId: string): Promise<TicketWithRelations | null>
  searchTickets(projectId: string, params: SearchTicketsParams): Promise<TicketWithRelations[]>
  createTicket(projectId: string, data: CreateTicketInput): Promise<TicketWithRelations>
  /**
   * Create several tickets together: all of them or none. They are numbered
   * and returned in the order given. Throws `TicketBatchError` when refused.
   */
  createTickets(
    projectId: string,
    tickets: CreateTicketInput[],
    options?: CreateTicketsOptions,
  ): Promise<CreatedTickets>
  updateTicket(
    projectId: string,
    ticketId: string,
    data: UpdateTicketInput,
  ): Promise<TicketWithRelations>
  /** Delete a ticket. The receipt holds what `restoreTickets` needs to undo it. */
  deleteTicket(projectId: string, ticketId: string): Promise<DeletedTicketReceipt>
  /**
   * Undo the deletion of tickets, given the undo tokens of their deletes: all
   * of them or none. Each comes back as it was, under its own id and number.
   * A token works once; sent again while its ticket is still there, the
   * request succeeds and lists the ticket in `alreadyRestored`.
   * Throws `TicketBatchError` when refused.
   */
  restoreTickets(projectId: string, undoTokens: string[]): Promise<RestoredTickets>
  /**
   * Move a ticket to another project, where it gets a new number and goes to
   * the bottom of the first column. It loses what belongs to the project it
   * leaves (sprint, labels, parent, subtasks, links, resolution). Projects are
   * named by key or id.
   */
  moveTicketToProject(
    projectId: string,
    ticketId: string,
    targetProjectId: string,
  ): Promise<MovedTicket>

  // Labels
  getLabels(projectId: string): Promise<LabelSummary[]>
  createLabel(projectId: string, data: CreateLabelInput): Promise<LabelSummary>
  updateLabel(projectId: string, labelId: string, data: UpdateLabelInput): Promise<LabelSummary>
  deleteLabel(projectId: string, labelId: string): Promise<void>

  // Sprints
  getSprints(projectId: string): Promise<SprintSummary[]>
  getActiveSprint(projectId: string): Promise<SprintSummary | null>
  /** The number the next sprint created in the project will get (not reserved) */
  getNextSprintNumber(projectId: string): Promise<number>
  createSprint(projectId: string, data: CreateSprintInput): Promise<SprintSummary>
  updateSprint(projectId: string, sprintId: string, data: UpdateSprintInput): Promise<SprintSummary>
  deleteSprint(projectId: string, sprintId: string): Promise<void>
  startSprint(projectId: string, sprintId: string, data: StartSprintInput): Promise<SprintSummary>
  completeSprint(
    projectId: string,
    sprintId: string,
    data: CompleteSprintInput,
  ): Promise<SprintSummary>
  extendSprint(projectId: string, sprintId: string, data: ExtendSprintInput): Promise<SprintSummary>
  reopenSprint(projectId: string, sprintId: string): Promise<SprintSummary>
  getSprintSettings(projectId: string): Promise<SprintSettings>
  updateSprintSettings(projectId: string, data: Partial<SprintSettings>): Promise<SprintSettings>

  // Members. Changes throw `HttpError` with the status when refused.
  getProjectMembers(projectId: string): Promise<UserSummary[]>
  addMember(projectId: string, data: AddMemberInput): Promise<MembershipResult>
  updateMember(
    projectId: string,
    memberId: string,
    data: UpdateMemberInput,
  ): Promise<MembershipResult>
  removeMember(projectId: string, memberId: string): Promise<void>

  // Users
  /** A user's page. Throws `HttpError` with the status when there is no such user. */
  getUserProfile(username: string): Promise<UserProfile>
  /** The projects a user is not a member of (system admins) */
  getAvailableProjects(username: string): Promise<AvailableProject[]>

  // The current user's account
  getTwoFactorStatus(): Promise<TwoFactorStatus>

  // Uploads
  getUploadConfig(): Promise<UploadConfig>

  // Burndown
  getBurndownData(projectId: string, sprintId: string, unit?: BurndownUnit): Promise<BurndownData>

  // Dashboard
  getDashboardStats(): Promise<DashboardStats>

  // Branding
  getBranding(): Promise<BrandingSettings>
}
