/**
 * Context building utilities for Claude Chat
 * Builds system prompts with relevant project/ticket context
 */

import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { type ProjectViewer, visibleProjectsWhere } from '@/lib/project-visibility'

interface ChatContext {
  projectId?: string
  ticketKey?: string
  mentionedUsers?: string[]
  referencedTickets?: string[]
}

interface ProjectContext {
  key: string
  name: string
  description: string | null
  columns: string[]
  labels: string[]
  activeSprint: string | null
  memberCount: number
  ticketCount: number
}

interface TicketContext {
  key: string
  title: string
  description: string | null
  type: string
  priority: string
  status: string
  assignee: string | null
  sprint: string | null
  storyPoints: number | null
  labels: string[]
}

/**
 * Build system prompt with context about the current project/ticket.
 *
 * The context comes from the request body, so everything it names is looked
 * up through the projects `viewer` can see; anything else is left out.
 */
export async function buildSystemPrompt(
  context: ChatContext,
  viewer: ProjectViewer,
): Promise<string> {
  const parts: string[] = []

  // Base system prompt
  parts.push(`You are a helpful assistant integrated into PUNT, a project management and issue tracking system.
You can help users manage their tickets, sprints, and projects through natural conversation.

When users ask you to do something, use the available tools to accomplish it. Be concise but helpful.

Key capabilities:
- List, create, and update tickets
- View project details and sprints
- Search for tickets by various criteria
- Help with sprint planning and ticket organization`)

  // Add project context if available
  if (context.projectId) {
    const projectCtx = await getProjectContext(context.projectId, viewer)
    if (projectCtx) {
      parts.push('')
      parts.push('## Current Project Context')
      parts.push(`You are viewing project **${projectCtx.key}** (${projectCtx.name}).`)
      if (projectCtx.description) {
        parts.push(`Description: ${projectCtx.description}`)
      }
      parts.push(`Columns: ${projectCtx.columns.join(', ')}`)
      if (projectCtx.labels.length > 0) {
        parts.push(`Labels: ${projectCtx.labels.join(', ')}`)
      }
      if (projectCtx.activeSprint) {
        parts.push(`Active sprint: ${projectCtx.activeSprint}`)
      }
      parts.push(`${projectCtx.ticketCount} tickets, ${projectCtx.memberCount} members`)
    }
  }

  // Add ticket context if available
  if (context.ticketKey) {
    const ticketCtx = await getTicketContext(context.ticketKey, viewer)
    if (ticketCtx) {
      parts.push('')
      parts.push('## Current Ticket Context')
      parts.push(`User is viewing ticket **${ticketCtx.key}**: ${ticketCtx.title}`)
      parts.push(
        `Type: ${ticketCtx.type}, Priority: ${ticketCtx.priority}, Status: ${ticketCtx.status}`,
      )
      if (ticketCtx.assignee) parts.push(`Assignee: ${ticketCtx.assignee}`)
      if (ticketCtx.sprint) parts.push(`Sprint: ${ticketCtx.sprint}`)
      if (ticketCtx.storyPoints !== null) parts.push(`Story points: ${ticketCtx.storyPoints}`)
      if (ticketCtx.labels.length > 0) parts.push(`Labels: ${ticketCtx.labels.join(', ')}`)
      if (ticketCtx.description) {
        parts.push(
          `Description: ${ticketCtx.description.slice(0, 500)}${ticketCtx.description.length > 500 ? '...' : ''}`,
        )
      }
    }
  }

  // Add context for @mentioned users
  if (context.mentionedUsers && context.mentionedUsers.length > 0) {
    const userContexts = await Promise.all(
      context.mentionedUsers.map((username) => getMentionedUserContext(username, viewer)),
    )
    const validContexts = userContexts.filter((ctx): ctx is NonNullable<typeof ctx> => ctx !== null)
    if (validContexts.length > 0) {
      parts.push('')
      parts.push('## Referenced Users (@mentions)')
      parts.push(
        'The user mentioned these team members in their message. Here is context about each:',
      )
      for (const userCtx of validContexts) {
        parts.push('')
        parts.push(`### @${userCtx.username}`)
        parts.push(`Name: ${userCtx.name}`)
        if (userCtx.email) parts.push(`Email: ${userCtx.email}`)
        if (userCtx.role) parts.push(`Role: ${userCtx.role}`)
        if (userCtx.assignedTicketCount > 0) {
          parts.push(`Assigned tickets: ${userCtx.assignedTicketCount}`)
        }
        if (userCtx.assignedTickets.length > 0) {
          parts.push(
            `Recent assigned tickets: ${userCtx.assignedTickets.map((t) => `${t.key} (${t.title})`).join(', ')}`,
          )
        }
      }
    }
  }

  // Add context for #referenced tickets
  if (context.referencedTickets && context.referencedTickets.length > 0) {
    const ticketContexts = await Promise.all(
      context.referencedTickets.map((key) => getTicketContext(key, viewer)),
    )
    const validTickets = ticketContexts.filter(
      (ctx): ctx is NonNullable<typeof ctx> => ctx !== null,
    )
    if (validTickets.length > 0) {
      parts.push('')
      parts.push('## Referenced Tickets (#tags)')
      parts.push('The user referenced these tickets in their message. Here is context about each:')
      for (const ticketCtx of validTickets) {
        parts.push('')
        parts.push(`### ${ticketCtx.key}: ${ticketCtx.title}`)
        parts.push(
          `Type: ${ticketCtx.type}, Priority: ${ticketCtx.priority}, Status: ${ticketCtx.status}`,
        )
        if (ticketCtx.assignee) parts.push(`Assignee: ${ticketCtx.assignee}`)
        if (ticketCtx.sprint) parts.push(`Sprint: ${ticketCtx.sprint}`)
        if (ticketCtx.storyPoints !== null) parts.push(`Story points: ${ticketCtx.storyPoints}`)
        if (ticketCtx.labels.length > 0) parts.push(`Labels: ${ticketCtx.labels.join(', ')}`)
        if (ticketCtx.description) {
          parts.push(
            `Description: ${ticketCtx.description.slice(0, 500)}${ticketCtx.description.length > 500 ? '...' : ''}`,
          )
        }
      }
    }
  }

  return parts.join('\n')
}

async function getProjectContext(
  projectId: string,
  viewer: ProjectViewer,
): Promise<ProjectContext | null> {
  try {
    const project = await db.project.findFirst({
      where: { id: projectId, ...visibleProjectsWhere(viewer) },
      include: {
        columns: {
          orderBy: { order: 'asc' },
          select: { name: true },
        },
        labels: {
          select: { name: true },
        },
        sprints: {
          where: { status: 'active' },
          select: { name: true },
          take: 1,
        },
        _count: {
          select: {
            tickets: true,
            members: true,
          },
        },
      },
    })

    if (!project) return null

    return {
      key: project.key,
      name: project.name,
      description: project.description,
      columns: project.columns.map((c) => c.name),
      labels: project.labels.map((l) => l.name),
      activeSprint: project.sprints[0]?.name ?? null,
      memberCount: project._count.members,
      ticketCount: project._count.tickets,
    }
  } catch {
    return null
  }
}

interface MentionedUserContext {
  username: string
  name: string
  email: string | null
  role: string | null
  assignedTicketCount: number
  assignedTickets: Array<{ key: string; title: string }>
}

async function getMentionedUserContext(
  username: string,
  viewer: ProjectViewer,
): Promise<MentionedUserContext | null> {
  try {
    // Open tickets of the mentioned user, in projects the viewer can see
    const visibleOpenTickets = { resolution: null, project: visibleProjectsWhere(viewer) }

    const user = await db.user.findFirst({
      where: {
        name: equalsIgnoreCase(username),
        isActive: true,
        // Only the viewer themselves or someone they share a project with
        ...(!viewer.isSystemAdmin && {
          OR: [
            { id: viewer.id },
            { projects: { some: { project: visibleProjectsWhere(viewer) } } },
          ],
        }),
      },
      select: {
        id: true,
        username: true,
        name: true,
        email: true,
        assignedTickets: {
          where: visibleOpenTickets,
          select: {
            number: true,
            title: true,
            project: { select: { key: true } },
          },
          orderBy: { updatedAt: 'desc' },
          take: 10,
        },
        _count: {
          select: {
            assignedTickets: {
              where: visibleOpenTickets,
            },
          },
        },
      },
    })

    if (!user) return null

    return {
      username: user.name,
      name: user.name,
      // Someone else's email address is for system admins only: what goes
      // into the prompt can come back out in the answer
      email: viewer.isSystemAdmin || user.id === viewer.id ? user.email : null,
      role: null, // Role is project-specific, not available here
      assignedTicketCount: user._count.assignedTickets,
      assignedTickets: user.assignedTickets.map((t) => ({
        key: `${t.project.key}-${t.number}`,
        title: t.title,
      })),
    }
  } catch {
    return null
  }
}

async function getTicketContext(
  ticketKey: string,
  viewer: ProjectViewer,
): Promise<TicketContext | null> {
  try {
    // Parse ticket key (e.g., "PUNT-123")
    const match = ticketKey.match(/^([A-Z]+)-(\d+)$/i)
    if (!match) return null

    const [, projectKey, numberStr] = match
    const number = parseInt(numberStr, 10)

    const ticket = await db.ticket.findFirst({
      where: {
        number,
        project: {
          key: projectKey.toUpperCase(),
          ...visibleProjectsWhere(viewer),
        },
      },
      include: {
        project: { select: { key: true } },
        column: { select: { name: true } },
        assignee: { select: { name: true } },
        sprint: { select: { name: true } },
        labels: { select: { name: true } },
      },
    })

    if (!ticket) return null

    return {
      key: `${ticket.project.key}-${ticket.number}`,
      title: ticket.title,
      description: ticket.description,
      type: ticket.type,
      priority: ticket.priority,
      status: ticket.column.name,
      assignee: ticket.assignee?.name ?? null,
      sprint: ticket.sprint?.name ?? null,
      storyPoints: ticket.storyPoints,
      labels: ticket.labels.map((l) => l.name),
    }
  } catch {
    return null
  }
}
