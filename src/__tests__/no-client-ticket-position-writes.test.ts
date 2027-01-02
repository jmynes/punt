import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A ticket's position (`order`) is computed in one place: the position rule in
 * `src/lib/ticket-order.ts`, applied by the board store and by the server's
 * `placeTickets()`. UI code says where a ticket goes (a column, a neighbouring
 * ticket) through the actions in `src/lib/actions/ticket-actions.ts`; it never
 * works out a position number and writes it with a ticket update, because two
 * writers that each pick a number can pick the same one (PUNT-451).
 */

const ROOTS = ['src/components', 'src/app/(app)']
const UPDATE_CALLS = ['updateTicketAPI(', 'updateTicket(', 'updateTickets(', 'updateTicketsAction(']

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
  })
}

/** The text of a call's arguments, from the opening parenthesis to its match. */
function callArguments(source: string, openParen: number): string {
  let depth = 0
  for (let i = openParen; i < source.length; i++) {
    if (source[i] === '(') depth++
    if (source[i] === ')' && --depth === 0) return source.slice(openParen, i + 1)
  }
  return source.slice(openParen)
}

function positionWrites(path: string): string[] {
  const source = readFileSync(path, 'utf8')
  const found: string[] = []
  for (const call of UPDATE_CALLS) {
    let at = source.indexOf(call)
    while (at !== -1) {
      const standsAlone = !/[\w.]/.test(source[at - 1] ?? '') || source[at - 1] === '.'
      if (standsAlone && /\border\s*[:,}]/.test(callArguments(source, at + call.length - 1))) {
        const line = source.slice(0, at).split('\n').length
        found.push(`${relative(process.cwd(), path)}:${line} ${call}…)`)
      }
      at = source.indexOf(call, at + call.length)
    }
  }
  return found
}

describe('UI code does not write ticket positions', () => {
  it('finds the calls it is meant to find', () => {
    const sample = `
      updateTickets(projectId, [{ ticketId, updates: { order: newOrder } }])
      await updateTicketAPI(projectId, id, { sprintId, order })
      updateTicketAPI(projectId, id, { sprintId: null })
    `
    const hits = UPDATE_CALLS.flatMap((call) => {
      const out: string[] = []
      let at = sample.indexOf(call)
      while (at !== -1) {
        if (/\border\s*[:,}]/.test(callArguments(sample, at + call.length - 1))) out.push(call)
        at = sample.indexOf(call, at + call.length)
      }
      return out
    })
    expect(hits).toEqual(['updateTicketAPI(', 'updateTickets('])
  })

  it('no component or page passes an `order` to a ticket update', () => {
    const offenders = ROOTS.flatMap((root) => sourceFiles(root)).flatMap(positionWrites)

    expect(offenders).toEqual([])
  })

  it.each([
    // A drop in the table, through section-move.ts
    ['src/components/sprints/sprint-backlog-view.tsx', 'dropTicketsInSection('],
    ['src/app/(app)/projects/[projectId]/backlog/page.tsx', 'dropTicketsInSection('],
    ['src/lib/actions/section-move.ts', 'rankTicketGroups('],
    // The context menu's Move > Top / Bottom, through send-to-edge.ts
    ['src/components/board/ticket-context-menu.tsx', 'sendTicketsToColumnEdge('],
    ['src/components/board/ticket-context-menu.tsx', 'sendTicketsToSectionEdge('],
    ['src/lib/actions/send-to-edge.ts', 'rankTicketGroups('],
  ])('%s reorders through the rank action', (path, action) => {
    expect(readFileSync(path, 'utf8')).toContain(action)
  })
})

describe('upgrading a database that holds tied positions', () => {
  it('`pnpm db:push` runs the repair, after the schema and the other backfills', () => {
    const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<
      string,
      string
    >

    expect(scripts['db:push']).toMatch(
      /prisma db push .*&& tsx prisma\/backfill-ticket-order\.ts\b/,
    )
    expect(scripts['db:backfill-ticket-order']).toBe('tsx prisma/backfill-ticket-order.ts')
  })
})
