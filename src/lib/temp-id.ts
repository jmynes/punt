/**
 * Optimistic placeholder ids.
 *
 * The client shows a new row before the server has saved it, under an id it
 * makes up, and swaps in the real row when the server answers:
 *
 *   temp-<timestamp>              a project or ticket being created
 *                                 (use-projects.ts, create-ticket-dialog.tsx)
 *   ticket-<timestamp>-<random>   a pasted or redone ticket
 *                                 (paste-tickets.ts, keyboard-shortcuts.tsx)
 *
 * The server has never heard of these ids. Queries keyed on one must wait for
 * the real id (`enabled: !isTempId(id)`), otherwise every one of them is a
 * request that can only fail.
 *
 * The patterns match the generated shapes exactly, so that real ids (cuids),
 * project keys (upper case) and demo-mode ids (`demo-...`) never match.
 */
const TEMP_ID_PATTERN = /^(?:temp-\d+|ticket-\d+-[a-z0-9]*)$/

/** True when the id is a client-side placeholder that the server does not know. */
export function isTempId(id: string | null | undefined): boolean {
  return typeof id === 'string' && TEMP_ID_PATTERN.test(id)
}

/**
 * True when every id is present and none is a placeholder, i.e. the server can
 * be asked about them. Use as a query's `enabled` condition.
 */
export function areServerIds(...ids: Array<string | null | undefined>): boolean {
  return ids.every((id) => !!id && !isTempId(id))
}
