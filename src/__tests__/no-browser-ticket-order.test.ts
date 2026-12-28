import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The order of tickets is their rank, stored on the server and the same for
 * everybody (src/lib/ticket-order.ts). No list keeps an order of its own in
 * the browser: the backlog used to (`backlogOrder` in the backlog store,
 * persisted to localStorage), so a reorder was only real in the browser that
 * made it, and "send to top" in the backlog never reached the server
 * (PUNT-462). Sorting by a column header is a view setting and is fine.
 */

const BANNED =
  /\b(backlogOrder|setBacklogOrder|clearBacklogOrder|pushBacklogReorder)\b|'backlogReorder'/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

describe('no ticket order is kept in the browser', () => {
  it('finds what it is meant to find', () => {
    expect(BANNED.test('setBacklogOrder(projectId, ids)')).toBe(true)
    expect(BANNED.test("entry.action.type === 'backlogReorder'")).toBe(true)
    expect(BANNED.test('const backlogOrdering = sortTickets(backlog, sort)')).toBe(false)
  })

  it('no source file keeps or reads a per-browser backlog order', () => {
    // The backlog store names the old key once, to drop it from settings an
    // earlier version persisted (covered by the store's own tests)
    const files = sourceFiles('src').filter((path) => !path.endsWith('stores/backlog-store.ts'))
    const hits = files.flatMap((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          BANNED.test(line) ? [`${relative(process.cwd(), path)}:${index + 1}`] : [],
        ),
    )

    expect(hits).toEqual([])
  })
})
