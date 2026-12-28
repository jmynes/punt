'use client'

import { useCallback, useRef, useState } from 'react'
import type { ReauthPurpose } from '@/lib/reauth'
import { confirmReauth } from '@/lib/reauth-client'
import { showToast } from '@/lib/toast'

/** What the confirmation dialog says when an action needs the password. */
export interface ReauthPrompt {
  title: string
  description: string
  actionLabel: string
  actionVariant?: 'default' | 'destructive'
}

/**
 * An action the server may refuse until the password has been confirmed.
 * Resolves to true when it was refused for that reason (and changed nothing
 * that a second run would repeat), false otherwise. It reports its own
 * successes and errors and must not reject.
 */
export type GatedAction = () => Promise<boolean>

/**
 * Runs actions that may need the user's password, asking for it only when the
 * server says so.
 *
 * `run(action, prompt)` tries the action. If the server wants a confirmation,
 * `open` turns true and the caller shows a dialog with `prompt`; `confirm`
 * (the dialog's submit) has the credentials confirmed once and then runs the
 * action again. While that confirmation is still fresh on the server, further
 * actions go through without a prompt.
 *
 * @param purpose - The kind of action, as the server names it
 */
export function useReauthGate(purpose: ReauthPurpose) {
  const [pending, setPending] = useState<{ action: GatedAction; prompt: ReauthPrompt } | null>(null)
  // Kept after the dialog closes so its text does not vanish while it fades out
  const lastPrompt = useRef<ReauthPrompt | null>(null)

  const run = useCallback(async (action: GatedAction, prompt: ReauthPrompt) => {
    if (await action()) {
      lastPrompt.current = prompt
      setPending({ action, prompt })
    }
  }, [])

  /**
   * Rejects with the server's message when the credentials are not accepted;
   * the dialog shows it and stays open.
   */
  const confirm = useCallback(
    async (password: string, totpCode?: string, isRecoveryCode?: boolean) => {
      if (!pending) return
      await confirmReauth(purpose, { password, totpCode, isRecoveryCode })
      setPending(null)
      if (await pending.action()) {
        // Confirmed a moment ago and still refused: do not ask in a loop
        showToast.error('Your confirmation was not accepted. Please try again.')
      }
    },
    [pending, purpose],
  )

  const cancel = useCallback(() => setPending(null), [])

  return {
    run,
    confirm,
    cancel,
    /** Whether the confirmation dialog should be showing */
    open: pending !== null,
    prompt: pending?.prompt ?? lastPrompt.current,
  }
}
