/**
 * Guards for undo of a ticket delete that need no database: the schema against
 * what a snapshot holds, and the API against endpoints that restore from a
 * request body. (What a restore does is tested against the database in
 * src/app/api/projects/[projectId]/tickets/restore/__tests__/route.db.test.ts.)
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { TICKET_SNAPSHOT_RELATIONS } from '../ticket-snapshot'

describe('what a ticket snapshot covers', () => {
  it('lists every model of the schema that refers to a ticket', () => {
    const schema = readFileSync(path.join(process.cwd(), 'prisma/schema.prisma'), 'utf8')
    const referring = new Set<string>()
    for (const [, model, body] of schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
      const refersToTicket = body
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .some(([name, type]) => !!name && /^Ticket(\[\]|\?)?$/.test(type ?? ''))
      if (refersToTicket) referring.add(model)
    }

    // A model that is missing here is not captured when a ticket is deleted
    // and is lost on undo: add it to TICKET_SNAPSHOT_RELATIONS, capture and
    // restore it in ticket-snapshot.ts, and seed and dump it in this file.
    expect([...referring].sort()).toEqual(Object.keys(TICKET_SNAPSHOT_RELATIONS).sort())
  })
})

describe('restore endpoints', () => {
  it.each(['comments/restore', 'activity/restore', 'links/restore'])(
    'has no %s endpoint that re-creates rows from a request body',
    (route) => {
      const dir = path.join(
        process.cwd(),
        'src/app/api/projects/[projectId]/tickets/[ticketId]',
        route,
      )
      expect(existsSync(path.join(dir, 'route.ts'))).toBe(false)
    },
  )

  it('has two restore endpoints under tickets, both of which take undo tokens and nothing else', () => {
    const api = path.join(process.cwd(), 'src/app/api')
    const found: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/[\\/]restore[\\/]route\.ts$/.test(full)) found.push(path.relative(api, full))
      }
    }
    walk(path.join(api, 'projects'))

    // A new restore endpoint must take what it restores from the server (an
    // undo token), never from the request: add it here with tests like these
    expect(found.sort()).toEqual([
      'projects/[projectId]/tickets/[ticketId]/attachments/restore/route.ts',
      'projects/[projectId]/tickets/restore/route.ts',
    ])
    for (const route of found) {
      const source = readFileSync(path.join(api, route), 'utf8')
      // The body is the tokens; what is written comes out of a verified token
      expect(source).toMatch(/z\.object\(\{\s*undoTokens: [^}]*\}\)/)
      expect(source).toContain('verifyUndoToken')
      expect(source).toContain('claimUndoTokens')
    }
  })
})
