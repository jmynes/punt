import { create } from 'zustand'
import { boardPlaces } from '@/lib/actions/board-places'
import type { BoardPlaces } from '@/lib/actions/types'
import type { ColumnWithTickets, LinkType, TicketWithRelations } from '@/types'

interface DeletedTicket {
  ticket: TicketWithRelations
  columnId: string
  /**
   * What brings the ticket back: the token the server answered the delete
   * with. An opaque string; the server restores from it and from nothing else.
   * Null or missing when the delete cannot be undone.
   */
  undoToken?: string | null
}

interface MovedTicket {
  ticketId: string
  fromColumnId: string
  toColumnId: string
}

interface PastedTicket {
  ticket: TicketWithRelations
  columnId: string
  /** Set once the paste was undone (the ticket deleted): what redo restores it from */
  undoToken?: string | null
}

interface UpdatedTicket {
  ticketId: string
  before: TicketWithRelations
  after: TicketWithRelations
}

interface SprintMovedTicket {
  ticketId: string
  fromSprintId: string | null
  toSprintId: string | null
}

export interface SprintMoveRanks {
  placesBefore: BoardPlaces
  placesAfter: BoardPlaces
  /** Every ticket the move ranked: the ones that changed sprint and the ones that did not */
  rankedIds: string[]
}

interface AttachmentInfo {
  id: string
  filename: string
  originalName: string
  mimetype: string
  size: number
  url: string
}

export interface AttachmentAction {
  projectId: string
  ticketId: string
  ticketKey: string
  attachment: AttachmentInfo
  /**
   * The undo token the server answered the removal of this attachment with:
   * what puts it back exactly as it was. Set on attachments that are removed
   * right now (a delete, or an add that was undone); null when the server
   * gave none.
   */
  undoToken?: string | null
}

export interface LinkAction {
  projectId: string
  ticketId: string
  ticketKey: string
  linkId: string
  linkType: LinkType
  targetTicketId: string
  targetTicketKey: string
  direction: 'outward' | 'inward'
}

/**
 * What lets an undo take the history of a change with it: the activity undo
 * token the server answered the change with, for one ticket
 * (`_activity.undoToken` of PATCH /tickets/[ticketId], `_activity.undoTokens`
 * of PATCH /tickets). Sent back with the request that reverts the change
 * (src/lib/actions/activity-tokens.ts).
 */
export interface ActivityToken {
  ticketId: string
  undoToken: string
}

// Different types of undoable actions
// Note: projectCreate and projectDelete are not supported since projects are now server-backed
type UndoAction =
  | { type: 'delete'; tickets: DeletedTicket[] }
  | {
      type: 'move'
      moves: MovedTicket[]
      fromColumnName: string
      toColumnName: string
      /** Who sat where before the move: what undo puts the moved tickets back by */
      placesBefore?: BoardPlaces
      /** Who sat where after it: what redo applies again */
      placesAfter?: BoardPlaces
      /**
       * A move made in the sprint/backlog table: undo and redo restore the
       * rank and leave the column (the status) as it is by then
       */
      rankOnly?: boolean
    }
  | { type: 'paste'; tickets: PastedTicket[] }
  | {
      type: 'update'
      tickets: UpdatedTicket[]
      // Where the tickets sat before the edit, kept when it moved one to
      // another column so that undo can put it back in its place
      placesBefore?: BoardPlaces
    }
  | {
      type: 'ticketCreate'
      ticket: TicketWithRelations
      columnId: string
      /** Set once the creation was undone (the ticket deleted): what redo restores it from */
      undoToken?: string | null
    }
  | {
      type: 'sprintMove'
      moves: SprintMovedTicket[]
      fromSprintName: string
      toSprintName: string
      /**
       * Set when the move also ranked tickets (a drop at a position, Move >
       * Top of another section): who sat where before and after, and the
       * tickets that were ranked. Undo and redo restore the rank with the
       * sprint. Without it only the sprint changes.
       */
      ranks?: SprintMoveRanks
    }
  | {
      type: 'columnRename'
      columnId: string
      oldName: string
      newName: string
      oldIcon: string | null
      newIcon: string | null
      oldColor: string | null
      newColor: string | null
    }
  | {
      type: 'columnDelete'
      column: ColumnWithTickets
      movedToColumnId: string
      /** The tickets the server moved, also those this tab did not know; absent: `column.tickets` */
      movedTicketIds?: string[]
    }
  | {
      type: 'columnCreate'
      columnId: string
      columnName: string
      movedTickets?: Array<{ ticketId: string; fromColumnId: string }>
    }
  | {
      type: 'attachmentAdd'
      attachments: AttachmentAction[]
    }
  | {
      type: 'attachmentDelete'
      attachments: AttachmentAction[]
    }
  | {
      type: 'linkCreate'
      link: LinkAction
    }
  | {
      type: 'bulkLinkCreate'
      links: LinkAction[]
    }
  | {
      type: 'linkDelete'
      link: LinkAction
    }
  | {
      type: 'linkUpdate'
      link: LinkAction
      oldLinkType: LinkType
      newLinkType: LinkType
    }

export interface UndoEntry {
  action: UndoAction
  timestamp: number
  projectId: string // Store which project this action belongs to
  /**
   * The tokens of the history entries the action wrote, one per ticket that
   * got entries (an edit or move of several tickets has several). Filled in
   * when the server answers; undo sends them with the requests that revert.
   */
  activityTokens?: ActivityToken[]
}

interface UndoState {
  // Stack of undo entries
  undoStack: UndoEntry[]
  // Stack of redo entries
  redoStack: UndoEntry[]
  // Whether an async undo/redo operation (e.g. API call) is in flight
  isProcessing: boolean
  setProcessing: (v: boolean) => void
  // Atomically check and set isProcessing - returns true if acquired, false if already processing
  tryStartProcessing: () => boolean

  // Add a delete action to the undo stack
  pushDeleted: (
    projectId: string,
    ticket: TicketWithRelations,
    columnId: string,
    isRedo?: boolean,
  ) => void
  pushDeletedBatch: (projectId: string, tickets: DeletedTicket[], isRedo?: boolean) => void

  // Add a paste action to the undo stack
  pushPaste: (projectId: string, tickets: PastedTicket[], isRedo?: boolean) => void

  // Update a ticket ID in a paste entry (called when temp ticket is replaced with server ticket)
  updatePastedTicketId: (
    projectId: string,
    tempId: string,
    serverTicket: TicketWithRelations,
  ) => void

  // Add a move action to the undo stack
  pushMove: (
    projectId: string,
    moves: MovedTicket[],
    fromColumnName: string,
    toColumnName: string,
    // A board (or its places) before and after the move. Only who sat where
    // is kept (`boardPlaces`), not the tickets
    placesBefore?: BoardPlaces,
    placesAfter?: BoardPlaces,
    isRedo?: boolean,
    rankOnly?: boolean,
  ) => void

  // Add an update action to the undo stack
  pushUpdate: (
    projectId: string,
    tickets: UpdatedTicket[],
    isRedo?: boolean,
    placesBefore?: BoardPlaces,
  ) => void

  // Add a sprint move action to the undo stack
  pushSprintMove: (
    projectId: string,
    moves: SprintMovedTicket[],
    fromSprintName: string,
    toSprintName: string,
    isRedo?: boolean,
    ranks?: SprintMoveRanks,
  ) => void

  // Add a ticket create action to the undo stack
  pushTicketCreate: (
    projectId: string,
    ticket: TicketWithRelations,
    columnId: string,
    isRedo?: boolean,
  ) => void

  // Add a column rename action to the undo stack
  pushColumnRename: (
    projectId: string,
    columnId: string,
    oldName: string,
    newName: string,
    oldIcon: string | null,
    newIcon: string | null,
    oldColor: string | null,
    newColor: string | null,
    isRedo?: boolean,
  ) => void

  // Add a column delete action to the undo stack
  pushColumnDelete: (
    projectId: string,
    column: ColumnWithTickets,
    movedToColumnId: string,
    isRedo?: boolean,
    movedTicketIds?: string[],
  ) => void

  // Add a column create action to the undo stack
  pushColumnCreate: (
    projectId: string,
    columnId: string,
    columnName: string,
    isRedo?: boolean,
    movedTickets?: Array<{ ticketId: string; fromColumnId: string }>,
  ) => void

  // Add an attachment add action to the undo stack
  pushAttachmentAdd: (projectId: string, attachments: AttachmentAction[], isRedo?: boolean) => void

  // Add an attachment delete action to the undo stack
  pushAttachmentDelete: (
    projectId: string,
    attachments: AttachmentAction[],
    isRedo?: boolean,
  ) => void

  // Add a link create action to the undo stack
  pushLinkCreate: (projectId: string, link: LinkAction, isRedo?: boolean) => void

  // Add a bulk link create action to the undo stack (single Ctrl+Z undoes all)
  pushBulkLinkCreate: (projectId: string, links: LinkAction[], isRedo?: boolean) => void

  // Add a link delete action to the undo stack
  pushLinkDelete: (projectId: string, link: LinkAction, isRedo?: boolean) => void

  // Add a link update action to the undo stack
  pushLinkUpdate: (
    projectId: string,
    link: LinkAction,
    oldLinkType: LinkType,
    newLinkType: LinkType,
    isRedo?: boolean,
  ) => void

  // Pop and return the most recent undo entry
  popUndo: () => UndoEntry | undefined

  // Push to redo stack (when undoing)
  pushRedo: (item: UndoEntry) => void

  // Put an entry back on top of the undo stack, leaving the redo stack as it
  // is (when an undo could not be carried out and has to stay available)
  pushUndo: (item: UndoEntry) => void

  // Take an entry off whichever stack holds it (when the action it records
  // turned out not to have happened). Returns whether it was found.
  discardEntry: (item: UndoEntry) => boolean

  // Pop from redo stack (for redo)
  popRedo: () => UndoEntry | undefined

  // Clear redo stack (when a new action is performed)
  clearRedo: () => void

  // Check if undo/redo is available
  canUndo: () => boolean
  canRedo: () => boolean
}

export const useUndoStore = create<UndoState>((set, get) => ({
  undoStack: [],
  redoStack: [],
  isProcessing: false,
  setProcessing: (v) => set({ isProcessing: v }),
  tryStartProcessing: () => {
    const state = get()
    if (state.isProcessing) return false
    set({ isProcessing: true })
    return true
  },

  pushDeleted: (projectId, ticket, columnId, isRedo = false) => {
    console.debug(`[SessionLog] Action: Delete ${isRedo ? '(Redo)' : ''}`, {
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'delete', tickets: [{ ticket, columnId }] },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushDeletedBatch: (projectId, tickets, isRedo = false) => {
    console.debug(`[SessionLog] Action: Batch Delete ${isRedo ? '(Redo)' : ''}`, {
      count: tickets.length,
      ticketIds: tickets.map((t) => t.ticket.id),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'delete', tickets },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushPaste: (projectId, tickets, isRedo = false) => {
    console.debug(`[SessionLog] Action: Paste ${isRedo ? '(Redo)' : ''}`, {
      count: tickets.length,
      ticketIds: tickets.map((t) => t.ticket.id),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'paste', tickets },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  updatePastedTicketId: (projectId, tempId, serverTicket) => {
    console.debug('[SessionLog] Internal: Updating pasted ticket ID', {
      projectId,
      tempId,
      serverId: serverTicket.id,
    })
    set((state) => ({
      undoStack: state.undoStack.map((entry) => {
        if (entry.projectId !== projectId || entry.action.type !== 'paste') {
          return entry
        }
        const pasteAction = entry.action
        const updatedTickets = pasteAction.tickets.map((pt) =>
          pt.ticket.id === tempId ? { ...pt, ticket: serverTicket } : pt,
        )
        // Only update if a ticket was actually changed
        if (updatedTickets.some((t, i) => t !== pasteAction.tickets[i])) {
          return { ...entry, action: { ...pasteAction, tickets: updatedTickets } }
        }
        return entry
      }),
      redoStack: state.redoStack.map((entry) => {
        if (entry.projectId !== projectId || entry.action.type !== 'paste') {
          return entry
        }
        const pasteAction = entry.action
        const updatedTickets = pasteAction.tickets.map((pt) =>
          pt.ticket.id === tempId ? { ...pt, ticket: serverTicket } : pt,
        )
        if (updatedTickets.some((t, i) => t !== pasteAction.tickets[i])) {
          return { ...entry, action: { ...pasteAction, tickets: updatedTickets } }
        }
        return entry
      }),
    }))
  },

  pushMove: (
    projectId,
    moves,
    fromColumnName,
    toColumnName,
    placesBefore,
    placesAfter,
    isRedo = false,
    rankOnly = false,
  ) => {
    console.debug(`[SessionLog] Action: Move ${isRedo ? '(Redo)' : ''}`, {
      count: moves.length,
      from: fromColumnName,
      to: toColumnName,
      ticketIds: moves.map((m) => m.ticketId),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'move',
            moves,
            fromColumnName,
            toColumnName,
            // Who sat where, not the tickets themselves: undo puts the moved
            // tickets back by their neighbours (column-restore.ts)
            placesBefore: placesBefore ? boardPlaces(placesBefore) : undefined,
            placesAfter: placesAfter ? boardPlaces(placesAfter) : undefined,
            ...(rankOnly && { rankOnly }),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushUpdate: (projectId, tickets, isRedo = false, placesBefore) => {
    console.debug(`[SessionLog] Action: Update ${isRedo ? '(Redo)' : ''}`, {
      count: tickets.length,
      ticketIds: tickets.map((t) => t.ticketId),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'update',
            tickets: tickets.map((t) => ({
              ticketId: t.ticketId,
              before: { ...t.before },
              after: { ...t.after },
            })),
            ...(placesBefore && { placesBefore }),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushSprintMove: (projectId, moves, fromSprintName, toSprintName, isRedo = false, ranks) => {
    console.debug(`[SessionLog] Action: Sprint Move ${isRedo ? '(Redo)' : ''}`, {
      count: moves.length,
      from: fromSprintName,
      to: toSprintName,
      ticketIds: moves.map((m) => m.ticketId),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'sprintMove',
            moves: moves.map((m) => ({ ...m })),
            fromSprintName,
            toSprintName,
            ...(ranks && {
              ranks: {
                placesBefore: boardPlaces(ranks.placesBefore),
                placesAfter: boardPlaces(ranks.placesAfter),
                rankedIds: [...ranks.rankedIds],
              },
            }),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushTicketCreate: (projectId, ticket, columnId, isRedo = false) => {
    console.debug(`[SessionLog] Action: Ticket Create ${isRedo ? '(Redo)' : ''}`, {
      ticketId: ticket.id,
      ticketTitle: ticket.title,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'ticketCreate', ticket: { ...ticket }, columnId },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushColumnRename: (
    projectId,
    columnId,
    oldName,
    newName,
    oldIcon,
    newIcon,
    oldColor,
    newColor,
    isRedo = false,
  ) => {
    console.debug(`[SessionLog] Action: Column Rename ${isRedo ? '(Redo)' : ''}`, {
      columnId,
      oldName,
      newName,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'columnRename',
            columnId,
            oldName,
            newName,
            oldIcon,
            newIcon,
            oldColor,
            newColor,
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushColumnDelete: (projectId, column, movedToColumnId, isRedo = false, movedTicketIds) => {
    console.debug(`[SessionLog] Action: Column Delete ${isRedo ? '(Redo)' : ''}`, {
      columnId: column.id,
      columnName: column.name,
      ticketCount: column.tickets.length,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'columnDelete',
            column: {
              ...column,
              tickets: column.tickets.map((t) => ({ ...t })),
            },
            movedToColumnId,
            movedTicketIds,
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushColumnCreate: (projectId, columnId, columnName, isRedo = false, movedTickets) => {
    console.debug(`[SessionLog] Action: Column Create ${isRedo ? '(Redo)' : ''}`, {
      columnId,
      columnName,
      projectId,
      movedTickets,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'columnCreate',
            columnId,
            columnName,
            ...(movedTickets && movedTickets.length > 0 ? { movedTickets } : {}),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushAttachmentAdd: (projectId, attachments, isRedo = false) => {
    console.debug(`[SessionLog] Action: Attachment Add ${isRedo ? '(Redo)' : ''}`, {
      count: attachments.length,
      attachmentIds: attachments.map((a) => a.attachment.id),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'attachmentAdd',
            attachments: attachments.map((a) => ({ ...a, attachment: { ...a.attachment } })),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushAttachmentDelete: (projectId, attachments, isRedo = false) => {
    console.debug(`[SessionLog] Action: Attachment Delete ${isRedo ? '(Redo)' : ''}`, {
      count: attachments.length,
      attachmentIds: attachments.map((a) => a.attachment.id),
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: {
            type: 'attachmentDelete',
            attachments: attachments.map((a) => ({ ...a, attachment: { ...a.attachment } })),
          },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushLinkCreate: (projectId, link, isRedo = false) => {
    console.debug(`[SessionLog] Action: Link Create ${isRedo ? '(Redo)' : ''}`, {
      linkId: link.linkId,
      linkType: link.linkType,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'linkCreate', link: { ...link } },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushBulkLinkCreate: (projectId, links, isRedo = false) => {
    console.debug(
      `[SessionLog] Action: Bulk Link Create (${links.length}) ${isRedo ? '(Redo)' : ''}`,
      {
        projectId,
        count: links.length,
      },
    )
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'bulkLinkCreate', links: links.map((l) => ({ ...l })) },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushLinkDelete: (projectId, link, isRedo = false) => {
    console.debug(`[SessionLog] Action: Link Delete ${isRedo ? '(Redo)' : ''}`, {
      linkId: link.linkId,
      linkType: link.linkType,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'linkDelete', link: { ...link } },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  pushLinkUpdate: (projectId, link, oldLinkType, newLinkType, isRedo = false) => {
    console.debug(`[SessionLog] Action: Link Update ${isRedo ? '(Redo)' : ''}`, {
      linkId: link.linkId,
      oldLinkType,
      newLinkType,
      projectId,
    })
    set((state) => ({
      undoStack: [
        ...state.undoStack,
        {
          action: { type: 'linkUpdate', link: { ...link }, oldLinkType, newLinkType },
          timestamp: Date.now(),
          projectId,
        },
      ],
      redoStack: isRedo ? state.redoStack : [],
    }))
  },

  popUndo: () => {
    const state = get()
    if (state.undoStack.length === 0) return undefined

    const item = state.undoStack[state.undoStack.length - 1]
    console.debug('[SessionLog] Action: Undo (Pop)', {
      type: item.action.type,
      timestamp: item.timestamp,
    })
    set({ undoStack: state.undoStack.slice(0, -1) })
    return item
  },

  pushRedo: (item) => {
    console.debug('[SessionLog] Internal: Pushing to Redo Stack', {
      type: item.action.type,
    })
    set((state) => ({
      redoStack: [...state.redoStack, item],
    }))
  },

  pushUndo: (item) => {
    console.debug('[SessionLog] Internal: Putting back on Undo Stack', {
      type: item.action.type,
    })
    set((state) => ({
      undoStack: [...state.undoStack, item],
    }))
  },

  discardEntry: (item) => {
    const state = get()
    const inUndo = state.undoStack.includes(item)
    const inRedo = state.redoStack.includes(item)
    if (!inUndo && !inRedo) return false
    console.debug('[SessionLog] Internal: Discarding entry', {
      type: item.action.type,
    })
    set({
      undoStack: inUndo ? state.undoStack.filter((e) => e !== item) : state.undoStack,
      redoStack: inRedo ? state.redoStack.filter((e) => e !== item) : state.redoStack,
    })
    return true
  },

  popRedo: () => {
    const state = get()
    if (state.redoStack.length === 0) return undefined

    const item = state.redoStack[state.redoStack.length - 1]
    console.debug('[SessionLog] Action: Redo (Pop)', {
      type: item.action.type,
      timestamp: item.timestamp,
    })
    set({ redoStack: state.redoStack.slice(0, -1) })
    return item
  },

  clearRedo: () => set({ redoStack: [] }),

  canUndo: () => get().undoStack.length > 0,
  canRedo: () => get().redoStack.length > 0,
}))

// Expose the store to the window for debugging
if (typeof window !== 'undefined') {
  ;(window as Window & { undoStore?: typeof useUndoStore }).undoStore = useUndoStore
}
