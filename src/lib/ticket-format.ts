'use client'

import { isTempId } from '@/lib/temp-id'
import { useProjectsStore } from '@/stores/projects-store'
import type { ColumnWithTickets, TicketWithRelations } from '@/types'

/** Shown in place of the number of a ticket the server has not saved yet. */
export const UNSAVED_TICKET_NUMBER = '…'

/**
 * A ticket's key for display: `PUNT-123`.
 *
 * A ticket that is still being created (shown under a placeholder id) has no
 * number yet. The one it carries is a guess, highest on the board plus one,
 * and the server can assign a higher one because numbers are never reused. So
 * it is shown as `PUNT-…` until the server has answered.
 */
export function formatTicketKey(
  projectKey: string,
  ticket: Pick<TicketWithRelations, 'id' | 'number'>,
): string {
  if (isTempId(ticket.id)) return `${projectKey}-${UNSAVED_TICKET_NUMBER}`
  return `${projectKey}-${ticket.number ?? ''}`.trim()
}

export function formatTicketId(ticket: TicketWithRelations): string {
  const project = useProjectsStore.getState().getProject(ticket.projectId)
  const projectKey = project?.key || 'TICKET'

  return formatTicketKey(projectKey, ticket)
}

export function formatTicketIds(columns: ColumnWithTickets[], ids: string[]): string[] {
  return ids
    .map((id) => {
      const t = columns.flatMap((c) => c.tickets).find((tk) => tk.id === id)
      return t ? formatTicketId(t) : id
    })
    .filter(Boolean)
}
