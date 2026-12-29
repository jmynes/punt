/**
 * The activity undo tokens of an undo entry.
 *
 * A change that is written to a ticket's history is answered with a token
 * per ticket. The entry of the action keeps them, and undo sends each with
 * the request that puts that ticket back: the server then deletes the history
 * entries of the change instead of writing new ones for the reversal
 * (src/lib/activity-undo.ts). There is no other way to remove them.
 *
 * Redo is a change like any other: its answers carry new tokens, which go
 * into the entry that undoes the redo.
 *
 * An undo made before the change was answered has no token yet: the fields
 * are restored all the same, and the history shows the change and its
 * reversal.
 */

import type { ActivityToken, UndoEntry } from '@/stores/undo-store'

/** How a restore talks to the server about history (see `undoing` and `redoing`). */
export interface ActivityExchange {
  /** Undo: the tokens of the change being taken back, for one ticket's request */
  tokensFor?: (ticketId: string) => string[] | undefined
  /** Redo, or any new change: called with each answer of the server */
  onAnswer?: (answer: unknown) => void
}

/**
 * The tokens in an answer of the server: of PATCH /tickets/[ticketId] (the
 * ticket with `_activity.undoToken`) or of PATCH /tickets
 * (`_activity.undoTokens`, one per ticket).
 */
export function activityTokensIn(answer: unknown): ActivityToken[] {
  if (!answer || typeof answer !== 'object') return []
  const { id, _activity } = answer as {
    id?: unknown
    _activity?: { undoToken?: unknown; undoTokens?: unknown }
  }
  if (!_activity || typeof _activity !== 'object') return []

  const tokens: ActivityToken[] = []
  if (typeof id === 'string' && typeof _activity.undoToken === 'string') {
    tokens.push({ ticketId: id, undoToken: _activity.undoToken })
  }
  if (Array.isArray(_activity.undoTokens)) {
    for (const item of _activity.undoTokens as Array<Partial<ActivityToken> | null>) {
      if (typeof item?.ticketId === 'string' && typeof item.undoToken === 'string') {
        tokens.push({ ticketId: item.ticketId, undoToken: item.undoToken })
      }
    }
  }
  return tokens
}

/** Keep the tokens of an answer in the entry of the action that was answered. */
export function keepActivityTokens(entry: UndoEntry | undefined, answer: unknown): void {
  if (!entry) return
  const tokens = activityTokensIn(answer)
  if (tokens.length > 0) entry.activityTokens = [...(entry.activityTokens ?? []), ...tokens]
}

/** The entry's tokens for one ticket; undefined when it has none. */
export function activityTokensFor(entry: UndoEntry, ticketId: string): string[] | undefined {
  const tokens = (entry.activityTokens ?? [])
    .filter((token) => token.ticketId === ticketId)
    .map((token) => token.undoToken)
  return tokens.length > 0 ? tokens : undefined
}

/** Every token of the entry, for a request that puts all its tickets back at once. */
export function allActivityTokens(entry: UndoEntry): string[] | undefined {
  const tokens = (entry.activityTokens ?? []).map((token) => token.undoToken)
  return tokens.length > 0 ? tokens : undefined
}

/** For the undo of `entry`: its requests carry the entry's tokens. */
export function undoing(entry: UndoEntry): ActivityExchange {
  return { tokensFor: (ticketId) => activityTokensFor(entry, ticketId) }
}

/** For a change `entry` will undo (a new action, or a redo): keep the tokens it is answered with. */
export function redoing(entry: UndoEntry | undefined): ActivityExchange {
  return { onAnswer: (answer) => keepActivityTokens(entry, answer) }
}
