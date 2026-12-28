import { NextResponse } from 'next/server'
import { handleApiError } from '@/lib/api-utils'
import { requireSystemAdmin } from '@/lib/auth-helpers'
import { db } from '@/lib/db'

export interface DatabaseStats {
  users: number
  projects: number
  tickets: number
  sprints: number
  labels: number
  columns: number
  comments: number
  attachments: number
  roles: number
  usersWithTotp: number
}

/**
 * GET /api/admin/database/stats
 * Get current database record counts
 */
export async function GET() {
  try {
    // Throws for anyone but a system admin; handleApiError answers 401 / 403
    await requireSystemAdmin()

    const [
      users,
      projects,
      tickets,
      sprints,
      labels,
      columns,
      comments,
      attachments,
      roles,
      usersWithTotp,
    ] = await Promise.all([
      db.user.count(),
      db.project.count(),
      db.ticket.count(),
      db.sprint.count(),
      db.label.count(),
      db.column.count(),
      db.comment.count(),
      db.attachment.count(),
      db.role.count(),
      db.user.count({ where: { totpEnabled: true } }),
    ])

    const stats: DatabaseStats = {
      users,
      projects,
      tickets,
      sprints,
      labels,
      columns,
      comments,
      attachments,
      roles,
      usersWithTotp,
    }

    return NextResponse.json(stats)
  } catch (error) {
    return handleApiError(error, 'fetch database stats')
  }
}
