/**
 * Tool executor for Claude Chat
 * Executes tool calls against PUNT's database for the user who is chatting.
 *
 * A tool must do exactly what that user could do through the API, no more and
 * no less:
 *   - It sees the projects the user sees (`visibleProjectsWhere`): the ones
 *     they are a member of, and every project for a system admin.
 *   - The tools that write require the permission of the route that does the
 *     same, checked with the route's own helper:
 *       create_ticket  tickets.create (POST tickets)
 *       update_ticket  tickets.manage_any, or tickets.manage_own for the user's
 *                      own ticket (PATCH tickets/[ticketId])
 *   - A write has the same side effects as the route's: the project's open
 *     boards are told (`projectEvents.emitTicketEvent`) and the ticket's
 *     activity timeline gets its entries (`src/lib/audit.ts`), attributed to
 *     the agent when the chat request came through an agent's API key.
 *
 * create_ticket goes through `createTicket` (`src/lib/ticket-create.ts`), the
 * function the ticket route uses, so the two cannot differ. The ticket route's
 * update has no such function yet; update_ticket makes the same audit and
 * event calls itself.
 */

import type { Prisma } from '@/generated/prisma/client'
import { isAllowed } from '@/lib/api-errors'
import {
  type AgentContext,
  agentColumns,
  computeTicketChanges,
  createActivityGroupId,
  type FieldChange,
  logBatchChanges,
} from '@/lib/audit'
import { requirePermission, requireTicketPermission } from '@/lib/auth-helpers'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { type ProjectViewer, visibleProjectsWhere } from '@/lib/project-visibility'
import { createTicket as createTicketInProject, createTicketSchema } from '@/lib/ticket-create'
import { getTicketUpdateEventType } from '@/lib/ticket-mutations-server'
import { moveTicketToColumn } from '@/lib/ticket-positions'
import type { ChatToolName } from './tools'

// biome-ignore lint/suspicious/noExplicitAny: dynamic AI model input
type ToolInput = Record<string, any>

interface ToolResult {
  success: boolean
  result: string
}

/**
 * The user a tool acts for: what decides which projects they see, and the
 * agent to attribute their writes to (null for a browser session).
 */
interface ToolActor extends ProjectViewer {
  agentId: string | null
  agentName: string | null
}

/**
 * Execute a tool call and return the result
 *
 * @param userId the user who is chatting (from `requireAuth()`, never from the model)
 * @param agent the same `requireAuth()` user when the request was made with an
 *   agent's API key: the tool's writes are attributed to that agent
 */
export async function executeTool(
  toolName: ChatToolName,
  input: ToolInput,
  userId: string,
  agent?: AgentContext | null,
): Promise<ToolResult> {
  try {
    // Read now, not when the conversation started: a tool call can come
    // minutes after the request was authenticated
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { id: true, isSystemAdmin: true, isActive: true },
    })
    if (!user?.isActive) {
      return { success: false, result: 'Error: this account is disabled or no longer exists' }
    }
    const actor: ToolActor = {
      id: user.id,
      isSystemAdmin: user.isSystemAdmin,
      ...agentColumns(agent),
    }

    switch (toolName) {
      case 'list_tickets':
        return await listTickets(input, actor)
      case 'get_ticket':
        return await getTicket(input, actor)
      case 'create_ticket':
        return await createTicket(input, actor)
      case 'update_ticket':
        return await updateTicket(input, actor)
      case 'list_projects':
        return await listProjects(actor)
      case 'get_project':
        return await getProject(input, actor)
      case 'list_sprints':
        return await listSprints(input, actor)
      case 'list_labels':
        return await listLabels(input, actor)
      default:
        return { success: false, result: `Unknown tool: ${toolName}` }
    }
  } catch (error) {
    return {
      success: false,
      result: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

async function listTickets(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const {
    projectKey,
    column,
    type,
    priority,
    assignee,
    sprint,
    resolution,
    search,
    limit = 20,
  } = input

  // The project, if the user can see it
  const project = await db.project.findFirst({
    where: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
  })

  if (!project) {
    return { success: false, result: `Project ${projectKey} not found or access denied` }
  }

  // Build where clause
  const where: Prisma.TicketWhereInput = { projectId: project.id }

  if (type) where.type = type
  if (priority) where.priority = priority
  if (resolution === 'resolved') {
    where.resolution = { not: null }
  } else if (resolution === 'unresolved') {
    where.resolution = null
  } else if (resolution) {
    where.resolution = resolution
  }

  let tickets = await db.ticket.findMany({
    where,
    include: {
      column: { select: { name: true } },
      assignee: { select: { name: true } },
      sprint: { select: { name: true } },
    },
    orderBy: { updatedAt: 'desc' },
  })

  // Apply case-insensitive filters in memory
  if (column) {
    const columnLower = column.toLowerCase()
    tickets = tickets.filter((t) => t.column.name.toLowerCase().includes(columnLower))
  }
  if (assignee) {
    const assigneeLower = assignee.toLowerCase()
    tickets = tickets.filter((t) => t.assignee?.name.toLowerCase().includes(assigneeLower))
  }
  if (sprint) {
    const sprintLower = sprint.toLowerCase()
    tickets = tickets.filter((t) => t.sprint?.name.toLowerCase().includes(sprintLower))
  }
  if (search) {
    const searchLower = search.toLowerCase()
    tickets = tickets.filter(
      (t) =>
        t.title.toLowerCase().includes(searchLower) ||
        t.description?.toLowerCase().includes(searchLower),
    )
  }

  // Apply limit after filtering
  tickets = tickets.slice(0, Math.min(limit, 100))

  if (tickets.length === 0) {
    return { success: true, result: 'No tickets found matching the criteria' }
  }

  const lines = tickets.map((t) => {
    const key = `${project.key}-${t.number}`
    const parts = [key, t.title, `[${t.column.name}]`, t.priority]
    if (t.assignee) parts.push(`→ ${t.assignee.name}`)
    if (t.storyPoints !== null) parts.push(`${t.storyPoints}pt`)
    return parts.join(' | ')
  })

  return {
    success: true,
    result: `Found ${tickets.length} ticket(s):\n${lines.join('\n')}`,
  }
}

async function getTicket(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const { key } = input
  const match = key.match(/^([A-Z]+)-(\d+)$/i)
  if (!match) {
    return { success: false, result: 'Invalid ticket key format' }
  }

  const [, projectKey, numberStr] = match
  const number = parseInt(numberStr, 10)

  const ticket = await db.ticket.findFirst({
    where: {
      number,
      project: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
    },
    include: {
      project: { select: { key: true } },
      column: { select: { name: true } },
      assignee: { select: { name: true } },
      sprint: { select: { name: true } },
      labels: { select: { name: true } },
      parent: { select: { number: true, title: true } },
    },
  })

  if (!ticket) {
    return { success: false, result: `Ticket ${key} not found or access denied` }
  }

  const lines = [
    `**${ticket.project.key}-${ticket.number}**: ${ticket.title}`,
    `Type: ${ticket.type} | Priority: ${ticket.priority} | Status: ${ticket.column.name}`,
  ]

  if (ticket.assignee) lines.push(`Assignee: ${ticket.assignee.name}`)
  if (ticket.sprint) lines.push(`Sprint: ${ticket.sprint.name}`)
  if (ticket.storyPoints !== null) lines.push(`Story Points: ${ticket.storyPoints}`)
  if (ticket.labels.length > 0) lines.push(`Labels: ${ticket.labels.map((l) => l.name).join(', ')}`)
  if (ticket.resolution) lines.push(`Resolution: ${ticket.resolution}`)
  if (ticket.parent)
    lines.push(`Parent: ${ticket.project.key}-${ticket.parent.number} (${ticket.parent.title})`)
  if (ticket.description) lines.push(`\nDescription:\n${ticket.description}`)

  return { success: true, result: lines.join('\n') }
}

async function createTicket(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const {
    projectKey,
    title,
    description,
    type = 'task',
    priority = 'medium',
    assignee,
    storyPoints,
    sprint,
    labels,
    parent,
  } = input

  // The project, if the user can see it
  const project = await db.project.findFirst({
    where: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
    include: {
      columns: { orderBy: { order: 'asc' }, take: 1 },
    },
  })

  if (!project) {
    return { success: false, result: `Project ${projectKey} not found or access denied` }
  }

  if (!(await isAllowed(requirePermission(actor.id, project.id, PERMISSIONS.TICKETS_CREATE)))) {
    return {
      success: false,
      result: `You do not have permission to create tickets in ${project.key}`,
    }
  }

  if (project.columns.length === 0) {
    return { success: false, result: 'Project has no columns configured' }
  }

  // The model names people, sprints, labels and the parent; the ticket API
  // takes ids. A name that matches nothing is left out, as before.
  let assigneeId: string | undefined
  if (assignee) {
    const projectMembers = await db.projectMember.findMany({
      where: { projectId: project.id },
      include: { user: { select: { id: true, name: true } } },
    })
    const assigneeLower = assignee.toLowerCase()
    assigneeId = projectMembers.find((m) => m.user.name.toLowerCase().includes(assigneeLower))?.user
      .id
  }

  let sprintId: string | undefined
  if (sprint) {
    const sprints = await db.sprint.findMany({
      where: { projectId: project.id },
    })
    const sprintLower = sprint.toLowerCase()
    sprintId = sprints.find((s) => s.name.toLowerCase() === sprintLower)?.id
  }

  let labelIds: string[] = []
  if (labels && labels.length > 0) {
    const allLabels = await db.label.findMany({
      where: { projectId: project.id },
    })
    const labelsLower = labels.map((l: string) => l.toLowerCase())
    labelIds = allLabels.filter((l) => labelsLower.includes(l.name.toLowerCase())).map((l) => l.id)
  }

  let parentId: string | undefined
  if (parent) {
    const parentMatch = parent.match(/^([A-Z]+)-(\d+)$/i)
    if (parentMatch) {
      // The parent must be a ticket of the same project (as the ticket API requires)
      const parentTicket = await db.ticket.findFirst({
        where: {
          number: parseInt(parentMatch[2], 10),
          projectId: project.id,
          project: { key: parentMatch[1].toUpperCase() },
        },
      })
      parentId = parentTicket?.id
    }
  }

  // From here on this is POST /api/projects/<key>/tickets: the same schema,
  // and the same function for the checks, the insert (number and rank
  // allocated under the project lock), the activity entry and the event
  const parsed = createTicketSchema.safeParse({
    title,
    description,
    type,
    priority,
    columnId: project.columns[0].id,
    assigneeId,
    sprintId,
    parentId,
    storyPoints,
    labelIds,
  })
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
    return { success: false, result: `Invalid ticket: ${problems.join('; ')}` }
  }

  const created = await createTicketInProject(actor, project.id, parsed.data)
  if ('invalid' in created) {
    return { success: false, result: created.invalid }
  }

  return {
    success: true,
    result: `Created ticket ${project.key}-${created.ticket.number}: ${created.ticket.title}`,
  }
}

/** A column as the activity timeline stores it, to draw its icon and colour. */
function columnForActivity(column: { name: string; icon: string | null; color: string | null }) {
  return JSON.stringify({ name: column.name, icon: column.icon, color: column.color })
}

async function updateTicket(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const { key, ...updates } = input
  const match = key.match(/^([A-Z]+)-(\d+)$/i)
  if (!match) {
    return { success: false, result: 'Invalid ticket key format' }
  }

  const [, projectKey, numberStr] = match
  const number = parseInt(numberStr, 10)

  const ticket = await db.ticket.findFirst({
    where: {
      number,
      project: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
    },
    include: {
      project: { select: { key: true } },
      column: { select: { name: true, icon: true, color: true } },
      sprint: { select: { name: true } },
      labels: { select: { id: true } },
    },
  })

  if (!ticket) {
    return { success: false, result: `Ticket ${key} not found or access denied` }
  }

  if (
    !(await isAllowed(
      requireTicketPermission(actor.id, ticket.projectId, ticket.creatorId, 'edit'),
    ))
  ) {
    return {
      success: false,
      result: `You do not have permission to edit ${ticket.project.key}-${ticket.number}`,
    }
  }

  const data: Prisma.TicketUpdateInput = {}
  const changes: string[] = []
  // A status change goes through the position rule, not through `data`
  let moveToColumnId: string | null = null

  // The ticket before and after, field by field as the activity timeline
  // names them, to log what really changed (see PATCH tickets/[ticketId])
  const before: Record<string, unknown> = {
    title: ticket.title,
    description: ticket.description,
    type: ticket.type,
    priority: ticket.priority,
    storyPoints: ticket.storyPoints,
    resolution: ticket.resolution,
    columnId: ticket.columnId,
    assigneeId: ticket.assigneeId,
    sprintId: ticket.sprintId,
    labels: ticket.labels.map((l) => l.id).sort(),
  }
  const after: Record<string, unknown> = {}
  let newColumn: { name: string; icon: string | null; color: string | null } | null = null
  let newSprintName: string | null = null

  if (updates.title) {
    data.title = updates.title
    after.title = updates.title
    changes.push(`title → "${updates.title}"`)
  }
  if (updates.description !== undefined) {
    data.description = updates.description
    after.description = updates.description
    changes.push('description updated')
  }
  if (updates.type) {
    data.type = updates.type
    after.type = updates.type
    changes.push(`type → ${updates.type}`)
  }
  if (updates.priority) {
    data.priority = updates.priority
    after.priority = updates.priority
    changes.push(`priority → ${updates.priority}`)
  }
  if (updates.storyPoints !== undefined) {
    data.storyPoints = updates.storyPoints
    after.storyPoints = updates.storyPoints
    changes.push(`points → ${updates.storyPoints ?? 'none'}`)
  }
  if (updates.resolution !== undefined) {
    data.resolution = updates.resolution
    if (updates.resolution) {
      data.resolvedAt = new Date()
    } else {
      data.resolvedAt = null
    }
    after.resolution = updates.resolution
    changes.push(`resolution → ${updates.resolution ?? 'none'}`)
  }

  // Handle column
  if (updates.column) {
    const columns = await db.column.findMany({
      where: { projectId: ticket.projectId },
    })
    const columnLower = updates.column.toLowerCase()
    const column = columns.find((c) => c.name.toLowerCase() === columnLower)
    if (column) {
      if (column.id !== ticket.columnId) moveToColumnId = column.id
      after.columnId = column.id
      newColumn = column
      changes.push(`status → ${column.name}`)
    }
  }

  // Handle assignee
  if (updates.assignee !== undefined) {
    if (updates.assignee === null) {
      data.assignee = { disconnect: true }
      after.assigneeId = null
      changes.push('assignee → none')
    } else {
      const projectMembers = await db.projectMember.findMany({
        where: { projectId: ticket.projectId },
        include: { user: { select: { id: true, name: true } } },
      })
      const assigneeLower = updates.assignee.toLowerCase()
      const assigneeUser = projectMembers.find((m) =>
        m.user.name.toLowerCase().includes(assigneeLower),
      )?.user
      if (assigneeUser) {
        data.assignee = { connect: { id: assigneeUser.id } }
        after.assigneeId = assigneeUser.id
        changes.push(`assignee → ${assigneeUser.name}`)
      }
    }
  }

  // Handle sprint
  if (updates.sprint !== undefined) {
    if (updates.sprint === null) {
      data.sprint = { disconnect: true }
      after.sprintId = null
      changes.push('sprint → backlog')
    } else {
      const sprints = await db.sprint.findMany({
        where: { projectId: ticket.projectId },
      })
      const sprintLower = updates.sprint.toLowerCase()
      const sprintObj = sprints.find((s) => s.name.toLowerCase() === sprintLower)
      if (sprintObj) {
        data.sprint = { connect: { id: sprintObj.id } }
        after.sprintId = sprintObj.id
        newSprintName = sprintObj.name
        changes.push(`sprint → ${sprintObj.name}`)
      }
    }
  }

  // Handle labels
  if (updates.labels) {
    const allLabels = await db.label.findMany({
      where: { projectId: ticket.projectId },
    })
    const labelsLower = updates.labels.map((l: string) => l.toLowerCase())
    const labelObjs = allLabels.filter((l) => labelsLower.includes(l.name.toLowerCase()))
    data.labels = { set: labelObjs.map((l) => ({ id: l.id })) }
    after.labels = labelObjs.map((l) => l.id).sort()
    changes.push(`labels → ${labelObjs.map((l) => l.name).join(', ') || 'none'}`)
  }

  // Only what differs from the ticket as it is. Nothing differs: nothing is
  // written, logged or announced.
  const fieldChanges = computeTicketChanges(before, after)
  if (fieldChanges.length === 0) {
    return { success: true, result: 'No changes to apply' }
  }

  if (moveToColumnId !== null) {
    // To the bottom of the new column, with the other changes in one transaction
    await moveTicketToColumn(db, ticket.projectId, ticket.id, moveToColumnId, data)
  } else {
    await db.ticket.update({ where: { id: ticket.id }, data })
  }

  // The activity timeline, in the shapes the ticket route stores: the column
  // with its icon and colour, the assignee by id, the sprint by name
  const activityChanges: FieldChange[] = fieldChanges.map((change) => {
    if (change.field === 'columnId' && newColumn) {
      return {
        field: 'status',
        oldValue: columnForActivity(ticket.column),
        newValue: columnForActivity(newColumn),
      }
    }
    if (change.field === 'assigneeId') {
      return { field: 'assignee', oldValue: change.oldValue, newValue: change.newValue }
    }
    if (change.field === 'sprintId') {
      return { field: 'sprint', oldValue: ticket.sprint?.name ?? null, newValue: newSprintName }
    }
    return change
  })
  await logBatchChanges(
    ticket.id,
    actor.id,
    activityChanges,
    activityChanges.length > 1 ? createActivityGroupId() : undefined,
    actor,
  )

  // Tell the project's open boards. No tab id: no tab made this change itself,
  // so every tab, the chatting one included, has to fetch the ticket.
  projectEvents.emitTicketEvent({
    type: getTicketUpdateEventType(
      moveToColumnId !== null,
      fieldChanges.some((change) => change.field === 'sprintId'),
    ),
    projectId: ticket.projectId,
    ticketId: ticket.id,
    userId: actor.id,
    timestamp: Date.now(),
  })

  return { success: true, result: `Updated ${key}: ${changes.join(', ')}` }
}

async function listProjects(actor: ToolActor): Promise<ToolResult> {
  const projects = await db.project.findMany({
    where: visibleProjectsWhere(actor),
    include: {
      _count: { select: { tickets: true, members: true } },
    },
    orderBy: { name: 'asc' },
  })

  if (projects.length === 0) {
    return { success: true, result: 'No projects found' }
  }

  const lines = projects.map(
    (p) => `${p.key} - ${p.name} (${p._count.tickets} tickets, ${p._count.members} members)`,
  )

  return { success: true, result: `Found ${projects.length} project(s):\n${lines.join('\n')}` }
}

async function getProject(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const { key } = input

  const project = await db.project.findFirst({
    where: { key: key.toUpperCase(), ...visibleProjectsWhere(actor) },
    include: {
      columns: { orderBy: { order: 'asc' }, select: { name: true } },
      labels: { select: { name: true } },
      sprints: {
        where: { status: { in: ['active', 'planning'] } },
        select: { name: true, status: true },
        orderBy: { createdAt: 'desc' },
      },
      _count: { select: { tickets: true, members: true } },
    },
  })

  if (!project) {
    return { success: false, result: `Project ${key} not found or access denied` }
  }

  const lines = [
    `**${project.key}**: ${project.name}`,
    project.description || 'No description',
    `Columns: ${project.columns.map((c) => c.name).join(' → ')}`,
    `Labels: ${project.labels.map((l) => l.name).join(', ') || 'none'}`,
    `Sprints: ${project.sprints.map((s) => `${s.name} (${s.status})`).join(', ') || 'none'}`,
    `${project._count.tickets} tickets, ${project._count.members} members`,
  ]

  return { success: true, result: lines.join('\n') }
}

async function listSprints(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const { projectKey, status } = input

  const project = await db.project.findFirst({
    where: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
  })

  if (!project) {
    return { success: false, result: `Project ${projectKey} not found or access denied` }
  }

  const where: Prisma.SprintWhereInput = { projectId: project.id }
  if (status) where.status = status

  const sprints = await db.sprint.findMany({
    where,
    include: {
      _count: { select: { tickets: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  if (sprints.length === 0) {
    return { success: true, result: 'No sprints found' }
  }

  const lines = sprints.map((s) => {
    const parts = [`${s.name} [${s.status}]`, `${s._count.tickets} tickets`]
    if (s.goal) parts.push(`Goal: ${s.goal}`)
    return parts.join(' | ')
  })

  return { success: true, result: `Found ${sprints.length} sprint(s):\n${lines.join('\n')}` }
}

async function listLabels(input: ToolInput, actor: ToolActor): Promise<ToolResult> {
  const { projectKey } = input

  const project = await db.project.findFirst({
    where: { key: projectKey.toUpperCase(), ...visibleProjectsWhere(actor) },
  })

  if (!project) {
    return { success: false, result: `Project ${projectKey} not found or access denied` }
  }

  const labels = await db.label.findMany({
    where: { projectId: project.id },
    orderBy: { name: 'asc' },
  })

  if (labels.length === 0) {
    return { success: true, result: 'No labels found' }
  }

  return {
    success: true,
    result: `Labels: ${labels.map((l) => l.name).join(', ')}`,
  }
}
