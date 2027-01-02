/**
 * Which label, column, sprint or role a name given to a tool means.
 *
 * Every tool that acts on one of them by name goes through here, so the rule
 * is the same everywhere:
 *
 * 1. An item with exactly that name, ignoring case. "Sprint 1" is the sprint
 *    "Sprint 1", whatever else contains those words and wherever it is in the
 *    list. Of names that differ only in case ("ux", "UX") the one written as
 *    given is meant.
 * 2. Otherwise the one item whose name contains it: "back" finds "Backend".
 * 3. More than one candidate is never decided here. The tool answers with the
 *    candidates and changes nothing. That includes two items with the very
 *    same name (the app allows that for columns and sprints).
 *
 * Spaces around the name are ignored. An empty name matches nothing: as a part
 * of a name it would match everything.
 */

export type NameMatch<T> =
  { kind: 'found'; item: T } | { kind: 'ambiguous'; candidates: T[] } | { kind: 'none' }

interface Named {
  name: string
}

const normalize = (name: string) => name.trim().toLowerCase()

/** True when `a` and `b` are the same name, ignoring case and outer spaces. */
export function isSameName(a: string, b: string): boolean {
  return normalize(a) === normalize(b)
}

/**
 * All items a name can stand for: those with exactly that name when there are
 * any, otherwise those whose name contains it. For filters, which may match
 * several; a tool that acts on one item uses `matchByName`.
 */
export function itemsNamed<T extends Named>(items: readonly T[], name: string): T[] {
  const wanted = normalize(name)
  if (!wanted) return []
  const exact = items.filter((item) => normalize(item.name) === wanted)
  if (exact.length > 0) return exact
  return items.filter((item) => normalize(item.name).includes(wanted))
}

/** The one item a name stands for, the candidates when it is not one, or none. */
export function matchByName<T extends Named>(items: readonly T[], name: string): NameMatch<T> {
  const candidates = itemsNamed(items, name)
  if (candidates.length === 0) return { kind: 'none' }
  if (candidates.length === 1) return { kind: 'found', item: candidates[0] }

  const asWritten = candidates.filter((item) => item.name.trim() === name.trim())
  if (asWritten.length === 1) return { kind: 'found', item: asWritten[0] }
  return { kind: 'ambiguous', candidates }
}

/** How many candidates an error names before it only counts the rest. */
const MAX_LISTED = 20

export type ResolvedName<T> = { item: T; error?: never } | { item?: never; error: string }

function resolve<T extends Named>(
  noun: string,
  items: readonly T[] | undefined,
  name: string,
  describe: (item: T) => string,
  whenSameName: string,
): ResolvedName<T> {
  const match = matchByName(items ?? [], name)
  if (match.kind === 'found') return { item: match.item }
  if (match.kind === 'none') {
    return { error: `${noun[0].toUpperCase()}${noun.slice(1)} not found: ${name}` }
  }

  const { candidates } = match
  const listed = candidates.slice(0, MAX_LISTED).map(describe).join(', ')
  const more = candidates.length > MAX_LISTED ? ` and ${candidates.length - MAX_LISTED} more` : ''
  const sameName = new Set(candidates.map((item) => item.name.trim())).size < candidates.length
  return {
    error:
      `Multiple ${noun}s match "${name}": ${listed}${more}. Nothing was changed. ` +
      (sameName ? whenSameName : 'Use the exact name.'),
  }
}

export function resolveLabel<T extends Named>(
  labels: readonly T[] | undefined,
  name: string,
): ResolvedName<T> {
  return resolve('label', labels, name, (label) => label.name, 'Use the exact name.')
}

export function resolveColumn<T extends Named & { order: number }>(
  columns: readonly T[] | undefined,
  name: string,
): ResolvedName<T> {
  return resolve(
    'column',
    columns,
    name,
    (column) => `${column.name} (position ${column.order + 1})`,
    'Columns with the same name cannot be told apart here: rename one on the board first.',
  )
}

/**
 * `itemsNamed` for sprints. A sprint can also be given as "#5", its permanent
 * number, which is how two sprints with the same name are told apart. A
 * sprint that is really called "#5" comes first.
 */
export function sprintsNamed<T extends Named & { number?: number | null }>(
  sprints: readonly T[],
  name: string,
): T[] {
  const number = /^#(\d+)$/.exec(name.trim())?.[1]
  if (number !== undefined && !sprints.some((sprint) => isSameName(sprint.name, name))) {
    return sprints.filter((sprint) => sprint.number === Number(number))
  }
  return itemsNamed(sprints, name)
}

export function resolveSprint<T extends Named & { number?: number | null; status: string }>(
  sprints: readonly T[] | undefined,
  name: string,
): ResolvedName<T> {
  const candidates = sprintsNamed(sprints ?? [], name)
  if (candidates.length === 1) return { item: candidates[0] }
  return resolve(
    'sprint',
    candidates,
    name,
    (sprint) =>
      `${sprint.name} (${sprint.number != null ? `#${sprint.number}, ` : ''}${sprint.status})`,
    'Use the sprint\'s number, for example "#5".',
  )
}
