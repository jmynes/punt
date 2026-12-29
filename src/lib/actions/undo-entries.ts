/**
 * Ctrl+Z and Ctrl+Y for moves, field edits and sprint changes.
 *
 * `keyboard-shortcuts.tsx` pops the entry and hands it to one of these. Each
 *
 *   1. changes the board store at once (the moved tickets back next to their
 *      neighbours, the edited fields back to their values);
 *   2. moves the entry to the other stack, so the opposite key takes it back;
 *   3. sends the same change to the server, and resolves to whether that
 *      worked.
 *
 * When the server refuses or cannot be reached, the action was not undone
 * (or redone) there. A toast says so and the promise resolves to false: the
 * caller refetches the tickets, so the board shows what is stored. The entry
 * goes back on the stack it came from when trying again could work, and is
 * dropped when it never can (undo-failure.ts).
 *
 * A board move and a table reorder are the same entry (`move`) and go through
 * the same code; a row sent to another section (`sprintMove`) restores its
 * sprint and its rank together.
 */

import { updateTicketAPI } from '@/hooks/queries/use-tickets'
import {
  allActivityTokens,
  keepActivityTokens,
  redoing,
  undoing,
} from '@/lib/actions/activity-tokens'
import { boardPlaces } from '@/lib/actions/board-places'
import {
  buildColumnRestoreUpdates,
  copyColumns,
  restorePlacement,
  restoreTicketPlaces,
} from '@/lib/actions/column-restore'
import { sendPlacements } from '@/lib/actions/placement-request'
import { restoreTicketEdits } from '@/lib/actions/ticket-edits'
import type { BoardPlaces } from '@/lib/actions/types'
import { carryOut, lastRegistered, redoFailure, undoFailure } from '@/lib/actions/undo-failure'
import { isDemoMode } from '@/lib/demo'
import { useBoardStore } from '@/stores/board-store'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'

type ActionOf<T extends UndoEntry['action']['type']> = Extract<UndoEntry['action'], { type: T }>

/** The entry's action, which the caller has checked to be of this type. */
function actionOf<T extends UndoEntry['action']['type']>(entry: UndoEntry, type: T): ActionOf<T> {
  if (entry.action.type !== type) {
    throw new Error(`Expected a ${type} undo entry, got ${entry.action.type}`)
  }
  return entry.action as ActionOf<T>
}

// ─── Moves (board drag, keyboard, Move > Top; table reorder) ─────────────────

/**
 * Undo a move: the moved tickets go back where the entry remembers them, on
 * the board as it is now (column-restore.ts).
 */
export function undoMove(entry: UndoEntry): Promise<boolean> {
  const { projectId } = entry
  const action = actionOf(entry, 'move')
  const restore = action.placesBefore
    ? restoreTicketPlaces(projectId, action.placesBefore, action.moves, {
        rankOnly: action.rankOnly,
      })
    : null
  if (!restore) {
    // An entry without places: only the columns are known
    const board = useBoardStore.getState()
    for (const move of action.moves) {
      board.moveTicket(projectId, move.ticketId, move.toColumnId, move.fromColumnId, 0)
    }
  }
  useUndoStore.getState().pushRedo(entry)

  return carryOut(
    async () => {
      if (restore) {
        // The same placements the store just applied: each moved ticket to
        // its column and the card it sat next to. Each request carries the
        // ticket's activity token: the history of the move goes with it.
        await restore.persist(undoing(entry))
      } else {
        const { tokensFor } = undoing(entry)
        for (const { ticketId, fromColumnId } of action.moves) {
          await updateTicketAPI(
            projectId,
            ticketId,
            { columnId: fromColumnId },
            {},
            tokensFor?.(ticketId),
          )
        }
      }
    },
    undoFailure('Could not undo the move', entry),
  )
}

/** Redo a move that was undone, on the board as it is now. */
export function redoMove(entry: UndoEntry): Promise<boolean> {
  const { projectId } = entry
  const action = actionOf(entry, 'move')
  const board = useBoardStore.getState()
  const restore = action.placesAfter
    ? restoreTicketPlaces(projectId, action.placesAfter, action.moves, {
        rankOnly: action.rankOnly,
      })
    : null
  const boardBefore = restore?.boardBefore ?? copyColumns(board.getColumns(projectId))
  if (!restore) {
    for (const move of action.moves) {
      board.moveTicket(projectId, move.ticketId, move.fromColumnId, move.toColumnId, 0)
    }
  }

  // Undoing it again returns the tickets to where they are now
  useUndoStore
    .getState()
    .pushMove(
      projectId,
      action.moves,
      action.fromColumnName,
      action.toColumnName,
      boardBefore,
      action.placesAfter,
      true,
      action.rankOnly,
    )
  const registered = lastRegistered()

  return carryOut(
    async () => {
      if (restore) {
        // A move like any other: undoing it again takes its history back
        await restore.persist(redoing(registered))
      } else {
        for (const move of action.moves) {
          keepActivityTokens(
            registered,
            await updateTicketAPI(projectId, move.ticketId, { columnId: move.toColumnId }),
          )
        }
      }
    },
    redoFailure('Could not redo the move', entry, registered),
  )
}

// ─── Field edits ─────────────────────────────────────────────────────────────

/**
 * Undo a field edit: the fields the edit changed get their previous values,
 * and only those (ticket-edits.ts).
 */
export function undoEdit(entry: UndoEntry): Promise<boolean> {
  const { projectId } = entry
  const action = actionOf(entry, 'update')
  const restore = restoreTicketEdits(projectId, action.tickets, 'undo', action.placesBefore)
  useUndoStore.getState().pushRedo(entry)

  return carryOut(
    // Each request carries the ticket's activity token: the history of the
    // edit goes with it
    () => restore.persist(undoing(entry)),
    undoFailure('Could not undo the change', entry),
  )
}

/** Redo a field edit that was undone. */
export function redoEdit(entry: UndoEntry): Promise<boolean> {
  const { projectId } = entry
  const action = actionOf(entry, 'update')
  const restore = restoreTicketEdits(projectId, action.tickets, 'redo')
  // Undoing it again returns a ticket the redo moved to where it is now
  useUndoStore.getState().pushUpdate(projectId, action.tickets, true, restore.placesBefore)
  const registered = lastRegistered()

  return carryOut(
    // An edit like any other: undoing it again takes its history back
    () => restore.persist(redoing(registered)),
    redoFailure('Could not redo the change', entry, registered),
  )
}

// ─── Sprint changes (rows sent to another section of the table) ──────────────

export interface SprintMoveRestore {
  /** Who sat where just before the restore: what the undo of a redo goes back to */
  placesBefore: BoardPlaces
  /**
   * Bring the server (or the demo data) to the same state, with one request:
   * every sprint and every rank, or nothing.
   *
   * @param activityUndoTokens undo: the tokens of the move being taken back
   * @returns the server's answer, which carries the tokens of a redo
   */
  persist: (activityUndoTokens?: string[]) => Promise<unknown>
}

/**
 * Take a sprint change back (`undo`) or apply it again (`redo`), on the board
 * as it is now. Tickets deleted since are left out.
 *
 * When the entry remembers ranks (the row was dropped at a position, or sent
 * to the top or bottom of the other section), each ranked ticket also goes
 * back next to the ticket it sat by: its status is not touched. Without ranks
 * only the sprint changes, as when the ticket was sent to the sprint without
 * a position. The sprints and the ranks go to the server as one request,
 * applied in one transaction (placement-request.ts).
 */
export function restoreSprintMove(
  projectId: string,
  action: Pick<ActionOf<'sprintMove'>, 'moves' | 'ranks'>,
  direction: 'undo' | 'redo',
): SprintMoveRestore {
  const board = useBoardStore.getState()
  const boardBefore = copyColumns(board.getColumns(projectId))
  const onBoard = new Set(boardBefore.flatMap((column) => column.tickets.map((t) => t.id)))

  const sprintOf = new Map<string, string | null>()
  for (const move of action.moves) {
    if (!onBoard.has(move.ticketId)) continue
    sprintOf.set(move.ticketId, direction === 'undo' ? move.fromSprintId : move.toSprintId)
  }
  if (sprintOf.size > 0) {
    board.updateTickets(
      projectId,
      // The sprint relation is cleared so that no stale sprint is shown
      [...sprintOf].map(([ticketId, sprintId]) => ({
        ticketId,
        updates: { sprintId, sprint: null },
      })),
    )
  }

  const { ranks } = action
  const steps = ranks
    ? buildColumnRestoreUpdates(
        direction === 'undo' ? ranks.placesBefore : ranks.placesAfter,
        boardBefore,
        ranks.rankedIds.map((ticketId) => ({ ticketId })),
        { rankOnly: true },
      )
    : []
  if (steps.length > 0) {
    board.placeTickets(
      projectId,
      steps.map((step) => restorePlacement(step.ticketId, undefined, step.position)),
    )
  }

  return {
    placesBefore: boardPlaces(boardBefore),
    persist: async (activityUndoTokens) => {
      if (isDemoMode()) {
        // No server: one ticket after the other into the demo data
        const sent = new Set<string>()
        for (const { ticketId, position } of steps) {
          sent.add(ticketId)
          const sprint = sprintOf.has(ticketId) ? { sprintId: sprintOf.get(ticketId) ?? null } : {}
          await updateTicketAPI(projectId, ticketId, sprint, position)
        }
        for (const [ticketId, sprintId] of sprintOf) {
          if (!sent.has(ticketId)) await updateTicketAPI(projectId, ticketId, { sprintId })
        }
        return null
      }

      // Applied in order, each on the result of the one before: a ticket's
      // sprint goes with its rank, the unranked ones change sprint only
      const ranked = new Set(steps.map((step) => step.ticketId))
      const sprint = (ticketId: string) =>
        sprintOf.has(ticketId) ? { sprintId: sprintOf.get(ticketId) ?? null } : {}
      return sendPlacements(
        projectId,
        [
          ...steps.map(({ ticketId, position }) => ({
            ticketIds: [ticketId],
            ...sprint(ticketId),
            ...position,
          })),
          ...[...sprintOf.keys()]
            .filter((ticketId) => !ranked.has(ticketId))
            .map((ticketId) => ({ ticketIds: [ticketId], ...sprint(ticketId) })),
        ],
        { failure: 'Failed to move tickets', activityUndoTokens },
      )
    },
  }
}

/** Undo a sprint change: the tickets return to their sprint, and to their rank. */
export function undoSprintMove(entry: UndoEntry): Promise<boolean> {
  const restore = restoreSprintMove(entry.projectId, actionOf(entry, 'sprintMove'), 'undo')
  useUndoStore.getState().pushRedo(entry)

  return carryOut(
    // One request, which carries the tokens of the move: its history goes with it
    () => restore.persist(allActivityTokens(entry)),
    undoFailure('Could not undo the sprint move', entry),
  )
}

/** Redo a sprint change that was undone. */
export function redoSprintMove(entry: UndoEntry): Promise<boolean> {
  const { projectId } = entry
  const action = actionOf(entry, 'sprintMove')
  const restore = restoreSprintMove(projectId, action, 'redo')
  useUndoStore.getState().pushSprintMove(
    projectId,
    action.moves,
    action.fromSprintName,
    action.toSprintName,
    true,
    action.ranks && {
      placesBefore: restore.placesBefore,
      placesAfter: action.ranks.placesAfter,
      rankedIds: action.ranks.rankedIds,
    },
  )
  const registered = lastRegistered()

  return carryOut(
    // A move like any other: undoing it again takes its history back
    async () => keepActivityTokens(registered, await restore.persist()),
    redoFailure('Could not redo the sprint move', entry, registered),
  )
}
