/**
 * Shared types for action modules.
 * These types are used by the unified action implementations.
 */

import type { ColumnWithTickets, TicketWithRelations } from '@/types'

/**
 * Who sat where on a board at one moment: each column with its tickets, and of
 * a ticket only what a later restore needs (its rank and its resolution). A
 * full `ColumnWithTickets[]` snapshot is one too.
 */
export type BoardPlaces = Array<{
  id: string
  tickets: Array<
    Pick<TicketWithRelations, 'id' | 'order' | 'updatedAt' | 'number' | 'resolution' | 'resolvedAt'>
  >
}>

/**
 * Ticket with its column ID, used for paste and delete operations.
 */
export interface TicketWithColumn {
  ticket: TicketWithRelations
  columnId: string
}

/**
 * A deleted ticket with what brings it back: the undo token the server
 * answered the delete with (null when the delete cannot be undone).
 */
export interface DeletedTicketWithToken extends TicketWithColumn {
  undoToken?: string | null
}

/**
 * Result of a paste operation.
 */
export interface PasteResult {
  success: boolean
  newTickets: TicketWithColumn[]
  error?: string
}

/**
 * Result of a delete operation.
 */
export interface DeleteResult {
  success: boolean
  deletedTickets: TicketWithColumn[]
  error?: string
}

/**
 * Result of a move operation.
 */
export interface MoveResult {
  success: boolean
  movedTickets: Array<{
    ticketId: string
    fromColumnId: string
    toColumnId: string
  }>
  originalColumns?: ColumnWithTickets[]
  afterColumns?: ColumnWithTickets[]
  error?: string
}

/**
 * Options for action operations.
 */
export interface ActionOptions {
  /** Custom toast duration in milliseconds */
  toastDuration?: number
}
