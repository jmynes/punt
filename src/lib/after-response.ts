import { after } from 'next/server'

/**
 * Run `task` once the response of the request being handled has been sent.
 *
 * For a notice that makes the browser act on something the response itself
 * delivers. Switching two-factor on or off re-issues the acting session's
 * cookie in the response and tells every tab of the user to check its session:
 * a tab that hears the notice before the browser has stored the new cookie
 * would find its session rejected and sign the whole browser out.
 *
 * Outside a request (tests, scripts) there is no response to wait for, and the
 * task runs at once.
 */
export function afterResponse(task: () => void | Promise<void>): void {
  try {
    after(task)
  } catch {
    task()
  }
}
