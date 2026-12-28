/**
 * The placement request: PATCH /api/projects/[projectId]/tickets.
 *
 * One request places tickets (each group next to a neighbouring ticket) and,
 * with `sprintId`, sends them to a sprint or the backlog. The server applies
 * all of it in one transaction, with the sprint history and the activity
 * entries: a row sent to another section of the sprint/backlog table changes
 * sprint and rank together, or nothing changes at all.
 */

import { undoRequest } from '@/lib/actions/undo-request'

/** Tickets that go to a sprint, to a rank next to a neighbour, or both. */
export interface SectionPlacement {
  ticketIds: string[]
  /** The sprint they go to (null: the backlog). Omitted: each stays in its sprint */
  sprintId?: string | null
  /** The ticket they land directly above */
  beforeTicketId?: string
  /** The ticket they land directly below */
  afterTicketId?: string
}

/** A ticket the server knows: not one that is still being created or pasted. */
function isSavedTicketId(id: string): boolean {
  return !id.startsWith('ticket-') && !id.startsWith('temp-')
}

/**
 * What can be sent of the placements: tickets the server knows, next to
 * neighbours it knows. A placement left with nothing to do is dropped.
 */
export function sendablePlacements(placements: readonly SectionPlacement[]): SectionPlacement[] {
  return placements.flatMap(({ ticketIds, sprintId, beforeTicketId, afterTicketId }) => {
    const saved = ticketIds.filter(isSavedTicketId)
    const position =
      beforeTicketId !== undefined && isSavedTicketId(beforeTicketId)
        ? { beforeTicketId }
        : afterTicketId !== undefined && isSavedTicketId(afterTicketId)
          ? { afterTicketId }
          : {}
    if (saved.length === 0) return []
    if (sprintId === undefined && Object.keys(position).length === 0) return []
    return [{ ticketIds: saved, ...(sprintId !== undefined && { sprintId }), ...position }]
  })
}

interface SendPlacementsOptions {
  /** What to say when the server refuses without a reason */
  failure: string
  /** The tab the request comes from (default: this tab) */
  tabId?: string
  /**
   * Undo: the activity tokens of the change this request takes back, so that
   * its history goes with it (activity-tokens.ts)
   */
  activityUndoTokens?: string[]
}

/**
 * Send placements as one request: all of them are applied, in order, or none.
 *
 * @returns the server's answer (`{ tickets, _activity }`), null when there
 *          was nothing to send
 * @throws HttpError when the server refuses
 */
export async function sendPlacements(
  projectId: string,
  placements: readonly SectionPlacement[],
  { failure, tabId, activityUndoTokens }: SendPlacementsOptions,
): Promise<unknown> {
  const sendable = sendablePlacements(placements)
  if (sendable.length === 0) return null

  const response = await undoRequest(`/api/projects/${projectId}/tickets`, 'PATCH', {
    body: {
      placements: sendable,
      ...(activityUndoTokens && activityUndoTokens.length > 0 && { activityUndoTokens }),
    },
    failure,
    ...(tabId !== undefined && { tabId }),
  })
  return response ? response.json().catch(() => null) : null
}
