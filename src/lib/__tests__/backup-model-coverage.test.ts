/**
 * Every model of the Prisma schema is either carried by a backup and removed
 * by a wipe, or is on a list below with the reason why not.
 *
 * Export, import and the two wipes each name their tables one by one, so a
 * model added to the schema is silently left out of all of them: its rows are
 * missing from every backup, and they survive a "wipe everything". This test
 * reads the models from the schema and the tables from the four places, and
 * fails for a model nobody decided about.
 *
 * When it fails for a new model: add it to the export (`database-export.ts`,
 * with its schema in `schemas/database-export.ts`), the import and its wipe
 * (`database-import.ts`) and the wipe route, or put it on a list here and say
 * why in one line.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (...path: string[]) => readFileSync(join(process.cwd(), ...path), 'utf8')

/** Models that are not in a backup: neither exported nor imported. */
const NOT_IN_BACKUPS: Record<string, string> = {
  Account: 'OAuth accounts of an Auth.js adapter; no adapter is used, so nothing writes the table',
  Session: 'database sessions of an Auth.js adapter; sessions are JWT cookies, the table is unused',
  RateLimit: 'attempt counters and the ids of used undo tokens: short-lived, and about this server',
  PasswordResetToken: 'a short-lived secret; a restore must not bring an old reset link back',
  EmailVerificationToken: 'a short-lived secret, like the reset token',
  ChatSession: 'the conversations of the chat panel are not part of a backup',
  ChatMessage: 'the messages of those conversations',
}

/** Models the import does not delete before it writes the backup's rows. */
const KEPT_BY_IMPORT: Record<string, string> = {
  SystemSettings: 'one row, overwritten with the settings of the backup (kept when it has none)',
  RateLimit: 'a used undo token stays used and a blocked client stays blocked across an import',
}

/** Models the "wipe entire database" route does not delete. */
const KEPT_BY_WIPE: Record<string, string> = {}

const modelName = (delegate: string) => delegate[0].toUpperCase() + delegate.slice(1)

const schemaModels = [...read('prisma', 'schema.prisma').matchAll(/^model (\w+) \{/gm)]
  .map((match) => match[1])
  .sort()

const exportSource = read('src', 'lib', 'database-export.ts')
const importSource = read('src', 'lib', 'database-import.ts')
const wipeRouteSource = read('src', 'app', 'api', 'admin', 'database', 'wipe', 'route.ts')

/** The body of the import's `wipeDatabase()`: from its declaration to the next top-level function. */
const importWipeSource = importSource.slice(
  importSource.indexOf('async function wipeDatabase('),
  importSource.indexOf('export async function importDatabase('),
)

const exported = new Set(
  [...exportSource.matchAll(/\bdb\.(\w+)\.find(?:Many|Unique|First)\(/g)].map((m) =>
    modelName(m[1]),
  ),
)
const imported = new Set(
  [...importSource.matchAll(/\btx\.(\w+)\.(?:create|createMany|upsert)\(/g)].map((m) =>
    modelName(m[1]),
  ),
)
const deletedBy = (source: string) =>
  new Set([
    ...[...source.matchAll(/\btx\.(\w+)\.deleteMany\(\)/g)].map((m) => modelName(m[1])),
    ...[...source.matchAll(/safeDeleteAll\('(\w+)'\)/g)].map((m) => m[1]),
  ])
const wipedByImport = deletedBy(importWipeSource)
const wipedByRoute = deletedBy(wipeRouteSource)

/** The models of the schema that are in neither the set nor the list. */
const undecided = (covered: Set<string>, listed: Record<string, string>) =>
  schemaModels.filter((model) => !covered.has(model) && !(model in listed))

/** Entries of a list that no longer hold: not a model any more, or covered after all. */
const stale = (covered: Set<string>, listed: Record<string, string>) =>
  Object.keys(listed).filter((model) => !schemaModels.includes(model) || covered.has(model))

describe('every Prisma model and the database backup', () => {
  it('finds the models and the tables each place names', () => {
    // If a refactoring moves the code, the patterns above find nothing and
    // every check below would pass or fail for the wrong reason
    expect(schemaModels.length).toBeGreaterThan(20)
    for (const found of [exported, imported, wipedByImport, wipedByRoute]) {
      expect(found.size).toBeGreaterThan(15)
      for (const model of found) expect(schemaModels).toContain(model)
    }
  })

  it('exports every model, or says why not', () => {
    expect(undecided(exported, NOT_IN_BACKUPS)).toEqual([])
  })

  it('imports every model, or says why not', () => {
    expect(undecided(imported, NOT_IN_BACKUPS)).toEqual([])
  })

  it('imports exactly what it exports', () => {
    expect([...imported].sort()).toEqual([...exported].sort())
  })

  it('removes every model before an import writes the backup, or says why not', () => {
    expect(undecided(wipedByImport, KEPT_BY_IMPORT)).toEqual([])
  })

  it('removes every model in a full wipe, or says why not', () => {
    expect(undecided(wipedByRoute, KEPT_BY_WIPE)).toEqual([])
  })

  it('has no entry on a list that is out of date', () => {
    expect(stale(new Set([...exported, ...imported]), NOT_IN_BACKUPS)).toEqual([])
    expect(stale(wipedByImport, KEPT_BY_IMPORT)).toEqual([])
    expect(stale(wipedByRoute, KEPT_BY_WIPE)).toEqual([])
  })

  it('gives a reason for every entry', () => {
    for (const list of [NOT_IN_BACKUPS, KEPT_BY_IMPORT, KEPT_BY_WIPE]) {
      for (const reason of Object.values(list)) expect(reason.length).toBeGreaterThan(20)
    }
  })
})
