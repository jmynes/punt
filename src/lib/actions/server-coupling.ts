/**
 * The server's answer to a ticket edit, taken over by the board.
 *
 * Used by the `updateTickets` action and by the ticket drawer's mutation
 * (`useUpdateTicket`), the two ways a field edit is saved.
 */

import { boardPlaces } from '@/lib/actions/board-places'
import type { BoardPlaces } from '@/lib/actions/types'
import { compareTicketRank } from '@/lib/ticket-order'
import { useBoardStore } from '@/stores/board-store'
import type { UndoEntry } from '@/stores/undo-store'
import type { TicketWithRelations } from '@/types'

/** Equal resolutions, or equal moments (a date may arrive as a JSON string). */
function same(a: string | Date | null | undefined, b: string | Date | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null
  if (a instanceof Date || b instanceof Date) return new Date(a).getTime() === new Date(b).getTime()
  return a === b
}

/** What `applyServerCoupling` reads of the server's answer to an edit. */
type SavedTicket = Pick<TicketWithRelations, 'id'> &
  Partial<Pick<TicketWithRelations, 'columnId' | 'order' | 'resolution' | 'resolvedAt'>>

/** The status and resolution the board shows for a ticket. */
export interface ShownCoupling {
  columnId: string
  resolution: TicketWithRelations['resolution']
  resolvedAt: TicketWithRelations['resolvedAt']
}

/** What the board shows for a ticket now; null when it is not on the board. */
export function shownCoupling(projectId: string, ticketId: string): ShownCoupling | null {
  for (const column of useBoardStore.getState().getColumns(projectId)) {
    const ticket = column.tickets.find((t) => t.id === ticketId)
    if (ticket) {
      return { columnId: column.id, resolution: ticket.resolution, resolvedAt: ticket.resolvedAt }
    }
  }
  return null
}

/**
 * Take over what the server made of an edit: the status and the resolution of
 * the ticket as it is stored now.
 *
 * An edit is sent as the fields the user changed; the server couples
 * resolution and status for the ticket it holds. The board has shown the
 * coupled change already, worked out from what this tab knew
 * (`effectiveTicketChanges`, src/lib/ticket-coupling.ts). Usually the two agree and nothing happens here.
 * They differ when the tab had not seen yet what somebody else did: the
 * ticket was moved, so it is in another column than this tab thought; or it
 * was resolved already, so the server kept the date it was resolved on. Then
 * the server's column (with the rank it has there), resolution and date
 * replace the ones this tab guessed.
 *
 * `expected` is what the board showed right after the edit was applied
 * (`shownCoupling`). A value the board no longer shows was changed again in
 * this tab while the request was on its way (the card was dragged on): the
 * answer is older than that change and must not undo it.
 */
export function applyServerCoupling(
  projectId: string,
  saved: SavedTicket | null,
  expected: ShownCoupling | null,
): void {
  if (!saved || typeof saved.id !== 'string' || !expected) return
  const shown = shownCoupling(projectId, saved.id)
  if (!shown) return

  const updates: Partial<TicketWithRelations> = {}
  if (
    typeof saved.columnId === 'string' &&
    shown.columnId === expected.columnId &&
    saved.columnId !== shown.columnId
  ) {
    updates.columnId = saved.columnId
    // Its rank among all tickets: where the other move put it
    if (typeof saved.order === 'number') updates.order = saved.order
  }
  if (
    saved.resolution !== undefined &&
    same(shown.resolution, expected.resolution) &&
    !same(saved.resolution, shown.resolution)
  ) {
    updates.resolution = saved.resolution
  }
  if (
    saved.resolvedAt !== undefined &&
    same(shown.resolvedAt, expected.resolvedAt) &&
    !same(saved.resolvedAt, shown.resolvedAt)
  ) {
    // The answer is JSON: a date arrives as a string
    updates.resolvedAt = saved.resolvedAt === null ? null : new Date(saved.resolvedAt)
  }
  if (Object.keys(updates).length > 0) {
    useBoardStore.getState().updateTicket(projectId, saved.id, updates)
  }
}

/** Where the ticket was and how it was resolved before the request, as the server had it. */
interface PreviousCoupling {
  columnId: string
  /** Its rank among the project's tickets then */
  order: number
  resolution: TicketWithRelations['resolution']
  resolvedAt: string | Date | null
}

/** The server's answer to an edit, with the ticket's state before it (`_previous`). */
type SavedEdit = SavedTicket & { _previous?: Partial<PreviousCoupling> | null }

function previousCoupling(saved: SavedEdit): PreviousCoupling | null {
  const previous = saved._previous
  if (!previous || typeof previous.columnId !== 'string' || typeof previous.order !== 'number') {
    return null
  }
  return {
    columnId: previous.columnId,
    order: previous.order,
    resolution: previous.resolution ?? null,
    resolvedAt: previous.resolvedAt ?? null,
  }
}

const asDate = (value: string | Date | null | undefined): Date | null =>
  value == null ? null : new Date(value)

/**
 * `places` with one ticket where the server had it: in `was.columnId`, at
 * rank `was.order` among the others (ranks count the project's tickets from
 * 0), with the resolution it had.
 */
function withTicketAt(places: BoardPlaces, ticketId: string, was: PreviousCoupling): BoardPlaces {
  const copy = boardPlaces(places)
  let ticket: BoardPlaces[number]['tickets'][number] | undefined
  for (const column of copy) {
    const index = column.tickets.findIndex((t) => t.id === ticketId)
    if (index >= 0) [ticket] = column.tickets.splice(index, 1)
  }
  const column = copy.find((c) => c.id === was.columnId)
  if (!ticket || !column) return places

  // A rank between the tickets that are at its place and just above it
  const others = copy
    .flatMap((c) => c.tickets.map((t) => ({ ...t, columnId: c.id })))
    .sort(compareTicketRank)
  const index = Math.min(Math.max(Math.trunc(was.order), 0), others.length)
  const order = index === 0 ? (others[0]?.order ?? 0) - 0.5 : others[index - 1].order + 0.5
  column.tickets.push({
    ...ticket,
    order,
    resolution: was.resolution,
    resolvedAt: asDate(was.resolvedAt),
  })
  return copy
}

/**
 * Make the undo entry of an edit say what the edit did on the server.
 *
 * The entry was written from what this tab showed. When the tab was behind
 * (somebody had moved or resolved the ticket and the tab had not seen it),
 * the entry's "before" holds a column or a resolution the ticket did not have
 * when it was edited, and undo would put that back: a ticket resolved from In
 * Progress would "return" to To Do. The server answers an edit with the
 * ticket's status and resolution as they were just before (`_previous`): the
 * entry's "before" and "after" take those and the saved ones, and the places
 * it remembers get the ticket where it really was.
 *
 * Only status and resolution are corrected: they are what the server couples,
 * and what `applyServerCoupling` corrects on the board.
 */
export function correctEditEntry(
  projectId: string,
  entry: UndoEntry | undefined,
  saved: SavedEdit | null,
): void {
  if (entry?.action.type !== 'update' || typeof saved?.id !== 'string') return
  const was = previousCoupling(saved)
  const edited = entry.action.tickets.find((ticket) => ticket.ticketId === saved.id)
  if (!was || !edited || typeof saved.columnId !== 'string' || saved.resolution === undefined) {
    return
  }

  const tabWasBehind = edited.before.columnId !== was.columnId
  edited.before = {
    ...edited.before,
    columnId: was.columnId,
    resolution: was.resolution,
    resolvedAt: asDate(was.resolvedAt),
  }
  edited.after = {
    ...edited.after,
    columnId: saved.columnId,
    resolution: saved.resolution,
    resolvedAt: asDate(saved.resolvedAt),
  }

  if (was.columnId === saved.columnId) return
  // The edit moved the ticket: undo returns it to where the server had it
  if (tabWasBehind || !entry.action.placesBefore) {
    const places =
      entry.action.placesBefore ?? boardPlaces(useBoardStore.getState().getColumns(projectId))
    entry.action.placesBefore = withTicketAt(places, saved.id, was)
  }
}
