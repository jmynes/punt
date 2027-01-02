import { NextResponse } from 'next/server'
import { z } from 'zod'
import { handleApiError, uniqueConflictToNull } from '@/lib/api-utils'
import {
  requireAuth,
  requireMembership,
  requirePermission,
  requireProjectByKey,
} from '@/lib/auth-helpers'
import { equalsIgnoreCase } from '@/lib/case-insensitive'
import { db } from '@/lib/db'
import { projectEvents } from '@/lib/events'
import { PERMISSIONS } from '@/lib/permissions'
import { LABEL_SELECT } from '@/lib/prisma-selects'

/**
 * Ticket summary for label usage preview.
 * Minimal fields needed to display in the affected tickets list.
 */
const TICKET_SUMMARY_SELECT = {
  id: true,
  number: true,
  title: true,
  project: {
    select: { key: true },
  },
} as const

/**
 * GET /api/projects/[projectId]/labels/[labelId]/tickets - Get tickets using this label
 * Requires project membership
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ projectId: string; labelId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, labelId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check project membership
    await requireMembership(user.id, projectId)

    // Verify label exists and belongs to this project
    const label = await db.label.findFirst({
      where: { id: labelId, projectId },
      select: {
        id: true,
        tickets: {
          select: TICKET_SUMMARY_SELECT,
          orderBy: { number: 'asc' },
        },
      },
    })

    if (!label) {
      return NextResponse.json({ error: 'Label not found' }, { status: 404 })
    }

    // Transform tickets to include the ticket key (e.g., PUNT-42)
    const tickets = label.tickets.map((ticket) => ({
      id: ticket.id,
      key: `${ticket.project.key}-${ticket.number}`,
      title: ticket.title,
    }))

    return NextResponse.json(tickets)
  } catch (error) {
    return handleApiError(error, 'fetch label tickets')
  }
}

const updateLabelSchema = z.object({
  // Trimmed first: a name of spaces only is refused, not dropped
  name: z.string().trim().min(1).max(50).optional(),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
})

/**
 * PATCH /api/projects/[projectId]/labels/[labelId] - Update a label
 * Requires labels.manage permission
 * Changes the name, the colour or both; the label stays on its tickets
 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ projectId: string; labelId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, labelId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check label management permission
    await requirePermission(user.id, projectId, PERMISSIONS.LABELS_MANAGE)

    const body = await request.json()
    const result = updateLabelSchema.safeParse(body)

    if (!result.success) {
      return NextResponse.json({ error: 'Invalid request data' }, { status: 400 })
    }

    const { name, color } = result.data

    // Check if at least one field is provided
    if (name === undefined && color === undefined) {
      return NextResponse.json({ error: 'No fields to update' }, { status: 400 })
    }

    // Verify label exists and belongs to this project
    const existingLabel = await db.label.findFirst({
      where: { id: labelId, projectId },
    })

    if (!existingLabel) {
      return NextResponse.json({ error: 'Label not found' }, { status: 404 })
    }

    // If the name is changing, no other label may have it (case-insensitive, as
    // on creation). The label's own name in another case is not a conflict.
    if (name !== undefined && name !== existingLabel.name) {
      const duplicate = await db.label.findFirst({
        where: { projectId, id: { not: labelId }, name: equalsIgnoreCase(name) },
        select: { id: true },
      })
      if (duplicate) {
        return NextResponse.json(
          { error: 'A label with this name already exists' },
          { status: 409 },
        )
      }
    }

    // Update the label
    const updatedLabel = await uniqueConflictToNull(
      db.label.update({
        where: { id: labelId },
        data: { name, color },
        select: LABEL_SELECT,
      }),
    )

    if (!updatedLabel) {
      // A concurrent request took the name between the check above and this update
      return NextResponse.json({ error: 'A label with this name already exists' }, { status: 409 })
    }

    // Emit real-time event for other clients
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitLabelEvent({
      type: 'label.updated',
      projectId,
      labelId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json(updatedLabel)
  } catch (error) {
    return handleApiError(error, 'update label')
  }
}

/**
 * DELETE /api/projects/[projectId]/labels/[labelId] - Delete a label
 * Requires labels.manage permission
 * Removes the label from all tickets that use it
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ projectId: string; labelId: string }> },
) {
  try {
    const user = await requireAuth()
    const { projectId: projectKey, labelId } = await params
    const projectId = await requireProjectByKey(projectKey)

    // Check label management permission
    await requirePermission(user.id, projectId, PERMISSIONS.LABELS_MANAGE)

    // Verify label exists and belongs to this project
    const label = await db.label.findFirst({
      where: { id: labelId, projectId },
    })

    if (!label) {
      return NextResponse.json({ error: 'Label not found' }, { status: 404 })
    }

    // Delete the label (Prisma will automatically disconnect from tickets)
    await db.label.delete({
      where: { id: labelId },
    })

    // Emit real-time event for other clients
    const tabId = request.headers.get('X-Tab-Id') || undefined
    projectEvents.emitLabelEvent({
      type: 'label.deleted',
      projectId,
      labelId,
      userId: user.id,
      tabId,
      timestamp: Date.now(),
    })

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'delete label')
  }
}
