import type {
  ActivityChangeData,
  ActivityTypeFilter,
  ActivityValueData,
  TicketActivityData,
} from './api-client.js'

/**
 * Parse a ticket key like "PUNT-2" into project key and number. The only
 * parser of ticket keys: every tool that takes one goes through it.
 *
 * It accepts the project keys the app accepts (`key` of `createProjectSchema`
 * in src/app/api/projects/route.ts): any 1 to 10 characters, stored in upper
 * case. So "AB2-15", "2B-1" and "MY-APP-3" are ticket keys; the number is
 * what follows the last hyphen.
 */
export function parseTicketKey(key: string): { projectKey: string; number: number } | null {
  const match = key.match(/^([\s\S]{1,10})-(\d+)$/)
  if (!match) return null
  return {
    projectKey: match[1].toUpperCase(),
    number: parseInt(match[2], 10),
  }
}

/**
 * Escape special markdown characters in text.
 * This prevents user-controlled content from being interpreted as markdown formatting.
 */
export function escapeMarkdown(text: string): string {
  // Escape backslashes first, then other special characters
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\*/g, '\\*')
    .replace(/_/g, '\\_')
    .replace(/`/g, '\\`')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]')
    .replace(/</g, '\\<')
    .replace(/>/g, '\\>')
    .replace(/~/g, '\\~')
    .replace(/\|/g, '\\|')
}

/**
 * A deleted user in plain text: the name they had with "(deleted user)", or
 * "Deleted user" once an administrator erased the record of the account.
 */
export function formatDeletedUser(user: { name: string | null }): string {
  return user.name ? `${escapeMarkdown(user.name)} (deleted user)` : 'Deleted user'
}

/**
 * Format who wrote a comment for display in a heading.
 * A comment written through an agent's API key names the agent as well as the
 * accountable user. System comments recorded before agent attribution existed
 * fall back to their source tag (e.g. "mcp").
 */
export function formatCommentAuthor(comment: {
  author: { name: string } | null
  /** The author by name, when their account was deleted since. */
  deletedAuthor?: { name: string | null } | null
  isSystemGenerated: boolean
  source: string | null
  agent?: { id: string | null; name: string } | null
}): string {
  const author = comment.author
    ? escapeMarkdown(comment.author.name)
    : comment.deletedAuthor
      ? formatDeletedUser(comment.deletedAuthor)
      : 'System'
  if (comment.agent) {
    return `${author} via agent ${escapeMarkdown(comment.agent.name)}`
  }
  if (comment.isSystemGenerated) {
    return `${author} _(${comment.source || 'system'})_`
  }
  return author
}

/**
 * Escape text for use in markdown table cells.
 * Pipes must be escaped to not break table structure.
 * Newlines are replaced with spaces to keep content on one line.
 */
export function escapeTableCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/\r/g, ' ')
}

/**
 * Truncate text to a maximum length, adding ellipsis if truncated.
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text
  return `${text.substring(0, maxLength - 3)}...`
}

/**
 * Escape and truncate text for table cells.
 * Combines escaping and truncation for safe table rendering.
 */
export function safeTableCell(text: string, maxLength = 50): string {
  return escapeTableCell(truncate(text, maxLength))
}

/**
 * Format a date for display (YYYY-MM-DD)
 */
export function formatDate(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  return d.toISOString().split('T')[0]
}

/**
 * Format a date with time for display (YYYY-MM-DD HH:MM UTC)
 */
export function formatDateTime(date: Date | string): string {
  const d = typeof date === 'string' ? new Date(date) : date
  const datePart = d.toISOString().split('T')[0]
  const hours = d.getUTCHours().toString().padStart(2, '0')
  const minutes = d.getUTCMinutes().toString().padStart(2, '0')
  return `${datePart} ${hours}:${minutes} UTC`
}

/**
 * Format a ticket for full detail display (get_ticket).
 * Organized into sections with compact key-value layout.
 */
export function formatTicket(ticket: {
  number: number
  title: string
  description?: string | null
  type: string
  priority: string
  storyPoints?: number | null
  estimate?: string | null
  startDate?: Date | string | null
  dueDate?: Date | string | null
  resolution?: string | null
  resolvedAt?: Date | string | null
  environment?: string | null
  affectedVersion?: string | null
  fixVersion?: string | null
  column?: { name: string } | null
  sprint?: { name: string; status: string } | null
  assignee?: { name: string; email?: string | null } | null
  creator?: { name: string } | null
  /** The reporter by name, when their account was deleted since. */
  deletedCreator?: { name: string | null } | null
  parent?: { number: number; title: string; type: string } | null
  labels?: { name: string; color: string }[]
  createdAt?: Date | string
  updatedAt?: Date | string
  project?: { key: string; name: string }
}): string {
  const projectKey = ticket.project?.key ?? 'UNKNOWN'
  const lines: string[] = []

  // Escape user-controlled content in heading
  lines.push(`## ${projectKey}-${ticket.number}: ${escapeMarkdown(ticket.title)}`)
  lines.push('')

  // Core fields (type/priority/resolution are controlled values, but column name is user-controlled)
  lines.push(`**Type:** ${ticket.type}  `)
  lines.push(`**Priority:** ${ticket.priority}  `)
  if (ticket.column) lines.push(`**Status:** ${escapeMarkdown(ticket.column.name)}  `)
  if (ticket.resolution) lines.push(`**Resolution:** ${escapeMarkdown(ticket.resolution)}  `)
  if (ticket.resolvedAt) lines.push(`**Resolved:** ${formatDateTime(ticket.resolvedAt)}  `)
  if (ticket.parent) {
    const parentKey = `${projectKey}-${ticket.parent.number}`
    lines.push(
      `**Parent:** ${parentKey} (${ticket.parent.type}): ${escapeMarkdown(ticket.parent.title)}  `,
    )
  }

  // People (names are user-controlled)
  if (ticket.assignee || ticket.creator || ticket.deletedCreator) {
    lines.push('')
    if (ticket.assignee) lines.push(`**Assignee:** ${escapeMarkdown(ticket.assignee.name)}  `)
    if (ticket.creator) lines.push(`**Reporter:** ${escapeMarkdown(ticket.creator.name)}  `)
    else if (ticket.deletedCreator) {
      lines.push(`**Reporter:** ${formatDeletedUser(ticket.deletedCreator)}  `)
    }
  }

  // Planning (sprint name and estimate are user-controlled)
  const planningFields: string[] = []
  if (ticket.sprint)
    planningFields.push(
      `**Sprint:** ${escapeMarkdown(ticket.sprint.name)} (${ticket.sprint.status})`,
    )
  if (ticket.storyPoints != null) planningFields.push(`**Points:** ${ticket.storyPoints}`)
  if (ticket.estimate) planningFields.push(`**Estimate:** ${escapeMarkdown(ticket.estimate)}`)
  if (planningFields.length > 0) {
    lines.push('')
    for (const f of planningFields) lines.push(`${f}  `)
  }

  // Dates
  const dateFields: string[] = []
  if (ticket.startDate) dateFields.push(`**Start:** ${formatDate(ticket.startDate)}`)
  if (ticket.dueDate) dateFields.push(`**Due:** ${formatDate(ticket.dueDate)}`)
  if (dateFields.length > 0) {
    lines.push('')
    for (const f of dateFields) lines.push(`${f}  `)
  }

  // Metadata (labels, environment, versions are user-controlled)
  const metaFields: string[] = []
  if (ticket.labels && ticket.labels.length > 0) {
    metaFields.push(`**Labels:** ${ticket.labels.map((l) => escapeMarkdown(l.name)).join(', ')}`)
  }
  if (ticket.environment) metaFields.push(`**Environment:** ${escapeMarkdown(ticket.environment)}`)
  if (ticket.affectedVersion)
    metaFields.push(`**Affected Version:** ${escapeMarkdown(ticket.affectedVersion)}`)
  if (ticket.fixVersion) metaFields.push(`**Fix Version:** ${escapeMarkdown(ticket.fixVersion)}`)
  if (metaFields.length > 0) {
    lines.push('')
    for (const f of metaFields) lines.push(`${f}  `)
  }

  // Description (user-controlled, escape markdown)
  if (ticket.description) {
    lines.push('')
    lines.push('**Description:**')
    lines.push(escapeMarkdown(ticket.description))
  }

  return lines.join('\n')
}

/**
 * Format a list of tickets as a markdown table
 */
export function formatTicketList(
  tickets: Array<{
    number: number
    title: string
    type: string
    priority: string
    column?: { name: string } | null
    sprint?: { name: string } | null
    assignee?: { name: string } | null
    storyPoints?: number | null
    parent?: { number: number } | null
    project?: { key: string }
  }>,
  projectKey?: string,
): string {
  if (tickets.length === 0) {
    return 'No tickets found.'
  }

  const lines: string[] = []
  lines.push('| Key | Title | Type | Priority | Status | Sprint | Assignee | Points | Parent |')
  lines.push('|-----|-------|------|----------|--------|--------|----------|--------|--------|')

  for (const ticket of tickets) {
    const pKey = projectKey ?? ticket.project?.key ?? 'UNKNOWN'
    const key = `${pKey}-${ticket.number}`
    // Escape and truncate user-controlled fields for safe table rendering
    const title = safeTableCell(ticket.title, 50)
    const status = ticket.column?.name ? safeTableCell(ticket.column.name, 20) : '-'
    const sprint = ticket.sprint?.name ? safeTableCell(ticket.sprint.name, 20) : '-'
    const assignee = ticket.assignee?.name ? safeTableCell(ticket.assignee.name, 20) : '-'
    const points = ticket.storyPoints ?? '-'
    const parent = ticket.parent ? `${pKey}-${ticket.parent.number}` : '-'

    lines.push(
      `| ${key} | ${title} | ${ticket.type} | ${ticket.priority} | ${status} | ${sprint} | ${assignee} | ${points} | ${parent} |`,
    )
  }

  lines.push('')
  lines.push(`Total: ${tickets.length} ticket(s)`)

  return lines.join('\n')
}

/**
 * Format a project for display
 */
export function formatProject(project: {
  key: string
  name: string
  description?: string | null
  color: string
  columns?: { name: string; order: number }[]
  _count?: { tickets: number; members?: number }
}): string {
  const lines: string[] = []

  // Escape user-controlled project name
  lines.push(`# ${project.key}: ${escapeMarkdown(project.name)}`)
  lines.push('')

  if (project.description) {
    lines.push(escapeMarkdown(project.description))
    lines.push('')
  }

  lines.push('| Field | Value |')
  lines.push('|-------|-------|')
  lines.push(`| Color | ${project.color} |`)
  if (project._count?.tickets != null) lines.push(`| Tickets | ${project._count.tickets} |`)
  if (project._count?.members != null) lines.push(`| Members | ${project._count.members} |`)

  if (project.columns && project.columns.length > 0) {
    lines.push('')
    lines.push('## Columns')
    lines.push('')
    for (const col of project.columns.sort((a, b) => a.order - b.order)) {
      lines.push(`- ${escapeMarkdown(col.name)}`)
    }
  }

  return lines.join('\n')
}

/**
 * Format a list of projects as markdown
 */
export function formatProjectList(
  projects: Array<{
    key: string
    name: string
    description?: string | null
    _count?: { tickets: number }
  }>,
): string {
  if (projects.length === 0) {
    return 'No projects found.'
  }

  const lines: string[] = []
  lines.push('| Key | Name | Description | Tickets |')
  lines.push('|-----|------|-------------|---------|')

  for (const project of projects) {
    // Escape and truncate user-controlled fields for safe table rendering
    const name = safeTableCell(project.name, 30)
    const desc = project.description ? safeTableCell(project.description, 40) : '-'
    const tickets = project._count?.tickets ?? '-'
    lines.push(`| ${project.key} | ${name} | ${desc} | ${tickets} |`)
  }

  lines.push('')
  lines.push(`Total: ${projects.length} project(s)`)

  return lines.join('\n')
}

/**
 * Format a sprint for display
 */
export function formatSprint(sprint: {
  name: string
  status: string
  goal?: string | null
  startDate?: Date | null
  endDate?: Date | null
  budget?: number | null
  tickets?: Array<{
    number: number
    title: string
    type: string
    priority: string
    column?: { name: string } | null
    storyPoints?: number | null
  }>
  project?: { key: string }
}): string {
  const lines: string[] = []

  // Escape user-controlled sprint name
  lines.push(`# Sprint: ${escapeMarkdown(sprint.name)}`)
  lines.push('')

  lines.push('| Field | Value |')
  lines.push('|-------|-------|')
  lines.push(`| Status | ${sprint.status} |`)
  // Escape user-controlled goal in table cell
  if (sprint.goal) lines.push(`| Goal | ${safeTableCell(sprint.goal, 100)} |`)
  if (sprint.startDate) lines.push(`| Start | ${formatDate(sprint.startDate)} |`)
  if (sprint.endDate) lines.push(`| End | ${formatDate(sprint.endDate)} |`)
  if (sprint.budget != null) lines.push(`| Capacity | ${sprint.budget} points |`)

  if (sprint.tickets && sprint.tickets.length > 0) {
    lines.push('')
    lines.push('## Tickets')
    lines.push('')
    lines.push(formatTicketList(sprint.tickets, sprint.project?.key))
  }

  return lines.join('\n')
}

/**
 * Format a list of sprints as markdown
 */
export function formatSprintList(
  sprints: Array<{
    name: string
    status: string
    goal?: string | null
    startDate?: Date | null
    endDate?: Date | null
  }>,
): string {
  if (sprints.length === 0) {
    return 'No sprints found.'
  }

  const lines: string[] = []
  lines.push('| Name | Status | Goal | Start | End |')
  lines.push('|------|--------|------|-------|-----|')

  for (const sprint of sprints) {
    // Escape user-controlled fields for safe table rendering
    const name = safeTableCell(sprint.name, 30)
    const goal = sprint.goal ? safeTableCell(sprint.goal, 30) : '-'
    const start = sprint.startDate ? formatDate(sprint.startDate) : '-'
    const end = sprint.endDate ? formatDate(sprint.endDate) : '-'
    lines.push(`| ${name} | ${sprint.status} | ${goal} | ${start} | ${end} |`)
  }

  lines.push('')
  lines.push(`Total: ${sprints.length} sprint(s)`)

  return lines.join('\n')
}

/** Longest field value shown in an activity line before it is cut. */
const ACTIVITY_VALUE_MAX = 120
/** Longest comment body shown in an activity line before it is cut. */
const ACTIVITY_COMMENT_MAX = 300

/** Fallback field name for change actions recorded without one. */
const ACTIVITY_ACTION_FIELDS: Record<string, string> = {
  moved: 'status',
  assigned: 'assignee',
  sprint_changed: 'sprint',
  labeled: 'labels',
  resolution_changed: 'resolution',
  priority_changed: 'priority',
  type_changed: 'type',
  parent_changed: 'parentId',
}

/**
 * Reduce an activity value to plain display text.
 * Status and assignee values arrive as JSON metadata (or, for assignees, as a
 * resolved user object) and are shown by name only, so that ids, colors and
 * email addresses never reach the output.
 */
function describeActivityValue(value: unknown): string {
  if (value === null || value === undefined || value === '' || value === 'null') return 'none'
  if (Array.isArray(value)) {
    return value.length > 0 ? value.map(describeActivityValue).join(', ') : 'none'
  }
  if (typeof value === 'object') {
    const meta = value as Record<string, unknown>
    if (typeof meta.name === 'string') {
      // An assignee whose account was deleted since is still named
      return meta.deleted === true ? `${meta.name} (deleted user)` : meta.name
    }
    if (typeof meta.ticketKey === 'string') {
      const link = typeof meta.linkType === 'string' ? `${meta.linkType} ` : ''
      const resolution = typeof meta.resolution === 'string' ? ` (${meta.resolution})` : ''
      return `${link}${meta.ticketKey}${resolution}`
    }
    return JSON.stringify(value)
  }
  if (typeof value !== 'string') return String(value)
  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      return describeActivityValue(JSON.parse(value))
    } catch {
      // Not JSON after all: show the text as it is
    }
  }
  return value
}

/**
 * Put text on one line, cut it to `maxLength` with a note giving the full
 * length, and escape it. Returns whether it was cut.
 */
function clipActivityText(text: string, maxLength: number): { text: string; clipped: boolean } {
  const flat = text.replace(/\s*\r?\n\s*/g, ' ').trim()
  if (flat.length <= maxLength) return { text: escapeMarkdown(flat), clipped: false }
  return {
    text: `${escapeMarkdown(flat.substring(0, maxLength))}… [truncated, ${flat.length} chars]`,
    clipped: true,
  }
}

/**
 * Format one change as "action | field: old → new", leaving out the parts an
 * entry does not have (e.g. "created" has neither field nor values).
 */
function formatActivityChange(change: ActivityChangeData): { text: string; clipped: boolean } {
  const action = change.action.replace(/_/g, ' ')
  const field = change.field ?? ACTIVITY_ACTION_FIELDS[change.action] ?? null
  const hasValues = change.oldValue !== null || change.newValue !== null
  if (!hasValues) {
    return { text: field ? `${action} | ${escapeMarkdown(field)}` : action, clipped: false }
  }
  const describe = (value: ActivityValueData) =>
    clipActivityText(describeActivityValue(value), ACTIVITY_VALUE_MAX)
  const oldValue = describe(change.oldValue)
  const newValue = describe(change.newValue)
  const values = `${oldValue.text} → ${newValue.text}`
  return {
    text: `${action} | ${field ? `${escapeMarkdown(field)}: ` : ''}${values}`,
    clipped: oldValue.clipped || newValue.clipped,
  }
}

/**
 * Format a page of a ticket's activity timeline (get_ticket_activity).
 * The API returns entries newest first; they are listed oldest first so the
 * history reads in the order it happened. One line per entry:
 * "timestamp | actor | action | field: old → new", with the changes of a
 * grouped entry indented beneath it.
 */
export function formatTicketActivity(
  ticketKey: string,
  activity: TicketActivityData,
  request: { limit?: number; type?: ActivityTypeFilter } = {},
): string {
  const lines: string[] = []
  let valueClipped = false
  let commentClipped = false

  if (activity.entries.length === 0) {
    lines.push(`No activity on **${ticketKey}**`)
  } else {
    const count = activity.entries.length
    lines.push(`## Activity on ${ticketKey}`)
    lines.push(`_${count} ${count === 1 ? 'entry' : 'entries'}, oldest first. Times are UTC._`)
    lines.push('')

    for (const entry of [...activity.entries].reverse()) {
      const actor = formatCommentAuthor({
        author: entry.user,
        deletedAuthor: entry.deletedUser,
        isSystemGenerated: entry.type === 'comment' && entry.isSystemGenerated,
        source: entry.type === 'comment' ? entry.source : null,
        agent: entry.agent,
      })
      const prefix = `- ${formatDateTime(entry.createdAt)} | ${actor} | `

      if (entry.type === 'comment') {
        const content = clipActivityText(entry.content, ACTIVITY_COMMENT_MAX)
        commentClipped ||= content.clipped
        const action = entry.isEdited ? 'commented (edited)' : 'commented'
        lines.push(`${prefix}${action} | ${content.text} _(comment ${entry.id})_`)
      } else if (entry.type === 'activity_group') {
        const changes = entry.changes.length
        lines.push(`${prefix}${changes} ${changes === 1 ? 'change' : 'changes'}`)
        for (const change of entry.changes) {
          const formatted = formatActivityChange(change)
          valueClipped ||= formatted.clipped
          lines.push(`  - ${formatted.text}`)
        }
      } else {
        const formatted = formatActivityChange(entry)
        valueClipped ||= formatted.clipped
        lines.push(`${prefix}${formatted.text}`)
      }
    }
  }

  const notes: string[] = []
  if (valueClipped) {
    notes.push(`Values longer than ${ACTIVITY_VALUE_MAX} characters are truncated.`)
  }
  if (commentClipped) {
    notes.push(
      `Comments longer than ${ACTIVITY_COMMENT_MAX} characters are truncated; use list_comments for full comment text.`,
    )
  }
  if (activity.hasMore && activity.nextCursor) {
    const args = [`key "${ticketKey}"`, `cursor "${activity.nextCursor}"`]
    if (request.limit !== undefined) args.push(`limit ${request.limit}`)
    if (request.type !== undefined) args.push(`type "${request.type}"`)
    notes.push(
      `More entries exist (older than those shown). To fetch them, call get_ticket_activity with ${args.join(', ')}.`,
    )
  }
  if (notes.length > 0) {
    lines.push('')
    lines.push(...notes)
  }

  return lines.join('\n')
}

/**
 * Create a text response for MCP
 */
export function textResponse(text: string) {
  return { content: [{ type: 'text' as const, text }] }
}

/**
 * Create an error response for MCP
 */
export function errorResponse(message: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${message}` }], isError: true }
}
