/**
 * What happens to an undo entry when its request fails.
 *
 * Ctrl+Z and Ctrl+Y change the screen at once and then ask the server. When
 * the server does not carry the step out, one of two things is true:
 *
 * - Trying again could work: the server did not answer, failed (5xx), wants
 *   the user signed in again (401) or is rate limiting (429). The entry stays
 *   where it was, so the same key tries again.
 * - It can never work: the server understood and refused (any other 4xx: the
 *   ticket or column is gone, the change is not allowed, the undo token has
 *   expired or was used, which is a 410). The entry is dropped. Left on top of
 *   its stack it would fail the same way on every press and block every older
 *   entry behind it.
 *
 * Either way a toast says which, and the caller shows what is stored (it
 * refetches). Every undo/redo branch reports its failures through here.
 */

import { isRetryableStatus, statusOfError } from '@/lib/http-error'
import { showToast } from '@/lib/toast'
import { type UndoEntry, useUndoStore } from '@/stores/undo-store'

export type UndoDirection = 'undo' | 'redo'

/** Whether the request that threw `error` could succeed if it were sent again. */
export function canRetry(error: unknown): boolean {
  return isRetryableStatus(statusOfError(error))
}

const RETRY_KEY: Record<UndoDirection, string> = { undo: 'Ctrl+Z', redo: 'Ctrl+Y' }

/** What the user is told to do, or that nothing can be done. */
export function failureVerdict(retryable: boolean, direction: UndoDirection): string {
  if (retryable) return `Press ${RETRY_KEY[direction]} to try again.`
  return direction === 'undo' ? 'It can no longer be undone.' : 'It can no longer be redone.'
}

/** What the toast of a failed step says under its title. */
export function failureDescription(error: unknown, direction: UndoDirection): string {
  if (canRetry(error)) {
    return `The server did not save it. ${failureVerdict(true, direction)}`
  }
  // A refusal comes with the server's reason (`HttpError` carries its `error` text)
  const reason = error instanceof Error && error.message !== '' ? error.message : null
  const verdict = failureVerdict(false, direction)
  return reason ? `${reason.replace(/[.\s]+$/, '')}. ${verdict}` : verdict
}

export interface FailureHandling {
  /** What could not be done: "Could not undo the move" */
  title: string
  direction: UndoDirection
  /** Trying again could work: put the entry where the same key finds it again */
  keep: () => void
  /** It can never work: take whatever the step left on the stacks off them */
  drop?: () => void
}

/**
 * A step failed: keep its entry for another try or drop it for good, and tell
 * the user which.
 *
 * @returns whether the entry was kept
 */
export function settleFailure(error: unknown, handling: FailureHandling): boolean {
  console.error(`${handling.title}:`, error)
  const kept = canRetry(error)
  if (kept) handling.keep()
  else handling.drop?.()
  showToast.error(handling.title, { description: failureDescription(error, handling.direction) })
  return kept
}

/**
 * Send an undo/redo that the board already shows to the server. On failure
 * the entry is kept or dropped (`settleFailure`).
 *
 * @returns whether the server carried it out; false tells the caller to show
 *          what is stored
 */
export async function carryOut(
  persist: () => Promise<unknown>,
  handling: FailureHandling,
): Promise<boolean> {
  try {
    await persist()
    return true
  } catch (error) {
    settleFailure(error, handling)
    return false
  }
}

/**
 * An undo did not reach the server: the action is still in effect, so its
 * entry leaves the redo stack and is the next thing to undo again. Nothing
 * happens when the entry is not on the redo stack any more (it was redone).
 */
export function putBackUndoneEntry(entry: UndoEntry): void {
  const store = useUndoStore.getState()
  if (store.redoStack.includes(entry) && store.discardEntry(entry)) store.pushUndo(entry)
}

/**
 * A redo did not reach the server: the action is still undone, so the undo
 * entry the redo registered is dropped and the original is the next thing to
 * redo again. Nothing happens when that undo entry is gone already.
 */
export function putBackRedoneEntry(entry: UndoEntry, registered: UndoEntry | undefined): void {
  const store = useUndoStore.getState()
  if (registered && store.undoStack.includes(registered) && store.discardEntry(registered)) {
    store.pushRedo(entry)
  }
}

/** How an undo the board already shows is settled when its request fails. */
export function undoFailure(title: string, entry: UndoEntry): FailureHandling {
  return {
    title,
    direction: 'undo',
    keep: () => putBackUndoneEntry(entry),
    // The entry was moved to the redo stack: it can be neither undone nor redone
    drop: () => {
      useUndoStore.getState().discardEntry(entry)
    },
  }
}

/** The same for a redo; `registered` is the undo entry the redo left. */
export function redoFailure(
  title: string,
  entry: UndoEntry,
  registered: UndoEntry | undefined,
): FailureHandling {
  return {
    title,
    direction: 'redo',
    keep: () => putBackRedoneEntry(entry, registered),
    drop: () => {
      if (registered) useUndoStore.getState().discardEntry(registered)
    },
  }
}

/** The undo entry a redo just registered (the top of the undo stack). */
export function lastRegistered(): UndoEntry | undefined {
  return useUndoStore.getState().undoStack.at(-1)
}
