/**
 * Guard: a case-insensitive exact match goes through `equalsIgnoreCase()`.
 *
 * `{ equals: value, mode: 'insensitive' }` is compiled to ILIKE by Prisma, and
 * ILIKE reads `_` and `%` in the value as wildcards. Underscores are allowed
 * in usernames, so a bare filter made "a_b" match "axb": at sign-in, at
 * registration and in every admin route that takes a username. Looking a user
 * up by an email address compared exactly (`where: { email }`) is the opposite
 * mistake: addresses are unique regardless of case, so the lookup misses the
 * account that is stored as "Bob@Example.com".
 *
 * `equalsIgnoreCase()` (src/lib/case-insensitive.ts) escapes the wildcards and
 * ignores case; `containsIgnoreCase()` does the same for a search
 * (`contains`), where "50%" must find the text "50%" and not everything. This is a source scan: it fails when a filter of either kind
 * appears outside that helper. If one is really meant, add it to ALLOWED with
 * the reason.
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')

/** Everything that talks to the database */
const DIRS = ['src', 'scripts', 'prisma', 'mcp/src']
const SKIPPED_DIRS = ['__tests__', 'node_modules', 'src/generated']

/** The helper itself is the one place that builds the filter */
const HELPER = 'src/lib/case-insensitive.ts'

/**
 * Filters that are meant to be what they are. Key: file path, value: how many
 * are expected there and why.
 */
const ALLOWED: Record<string, { count: number; reason: string }> = {}

/** `{ equals: <anything>, mode: 'insensitive' }`, on one line or several */
const BARE_INSENSITIVE_EQUALS =
  /\{\s*equals\s*:[^{}]*?,\s*mode\s*:\s*['"]insensitive['"]\s*,?\s*\}/g

/**
 * `{ contains: <anything>, mode: 'insensitive' }`: a search, with the same
 * wildcards. `containsIgnoreCase()` escapes them.
 */
const BARE_INSENSITIVE_CONTAINS =
  /\{\s*contains\s*:[^{}]*?,\s*mode\s*:\s*['"]insensitive['"](?:\s+as\s+const)?\s*,?\s*\}/g

/**
 * A user looked up by a username or an email address compared exactly:
 * `user.findUnique({ where: { email } })`, `{ where: { username: name } }`.
 */
const EXACT_ACCOUNT_LOOKUP =
  /\buser\s*\.\s*(?:findUnique|findUniqueOrThrow|findFirst|findFirstOrThrow|findMany|count)\s*\(\s*\{\s*where\s*:\s*\{\s*(?:username|email)\b(?!\s*:\s*equalsIgnoreCase\s*\()/g

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.includes(entry.name) || SKIPPED_DIRS.includes(relative)) continue
      files.push(...sourceFiles(relative))
    } else if (/\.(ts|tsx|mts|mjs)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      files.push(relative)
    }
  }
  return files
}

/** Source with comments blanked out, so documentation may show the pattern. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replace(
      /(^|[^:'"`\\])\/\/[^\n]*/g,
      (match, lead: string) => lead + ' '.repeat(match.length - lead.length),
    )
}

function matches(source: string, pattern: RegExp): Array<{ line: number; text: string }> {
  const code = withoutComments(source)
  return [...code.matchAll(pattern)].map((match) => ({
    line: code.slice(0, match.index).split('\n').length,
    text: match[0].replace(/\s+/g, ' '),
  }))
}

const files = DIRS.flatMap(sourceFiles).filter((file) => file !== HELPER)

describe('case-insensitive exact matches go through equalsIgnoreCase()', () => {
  it('scans the code that talks to the database', () => {
    expect(files.length).toBeGreaterThan(300)
    expect(files).toContain('src/lib/auth.ts')
    expect(files).toContain('src/app/api/admin/users/[username]/route.ts')
    expect(files).toContain('scripts/setup.ts')
    expect(files).toContain('mcp/src/tools/members.ts')
  })

  it('recognises the filters it is looking for', () => {
    const bare = `where: { username: { equals: name, mode: 'insensitive' } }`
    const multiline = `where: {\n  email: {\n    equals: user.email,\n    mode: "insensitive",\n  },\n}`
    const helper = `where: { username: equalsIgnoreCase(name) }`
    const search = `where: { name: { contains: query, mode: 'insensitive' } }`
    expect(matches(bare, BARE_INSENSITIVE_EQUALS)).toHaveLength(1)
    expect(matches(multiline, BARE_INSENSITIVE_EQUALS)).toHaveLength(1)
    expect(matches(helper, BARE_INSENSITIVE_EQUALS)).toHaveLength(0)
    expect(matches(search, BARE_INSENSITIVE_EQUALS)).toHaveLength(0)
    expect(matches(`// { equals: name, mode: 'insensitive' }`, BARE_INSENSITIVE_EQUALS)).toEqual([])

    expect(matches(`db.user.findUnique({ where: { email } })`, EXACT_ACCOUNT_LOOKUP)).toHaveLength(
      1,
    )
    expect(
      matches(`tx.user.findFirst({\n  where: { username: name },\n})`, EXACT_ACCOUNT_LOOKUP),
    ).toHaveLength(1)
    expect(
      matches(
        `db.user.findFirst({ where: { email: equalsIgnoreCase(email) } })`,
        EXACT_ACCOUNT_LOOKUP,
      ),
    ).toHaveLength(0)
    expect(matches(`db.user.findUnique({ where: { id } })`, EXACT_ACCOUNT_LOOKUP)).toHaveLength(0)
    expect(
      matches(`db.invitation.findMany({ where: { email } })`, EXACT_ACCOUNT_LOOKUP),
    ).toHaveLength(0)
  })

  it('has no bare { equals, mode: "insensitive" } filter', () => {
    const found: string[] = []
    for (const file of files) {
      const hits = matches(readFileSync(path.join(ROOT, file), 'utf8'), BARE_INSENSITIVE_EQUALS)
      if (hits.length !== (ALLOWED[file]?.count ?? 0)) {
        found.push(...hits.map((hit) => `${file}:${hit.line}: ${hit.text}`))
      }
    }
    expect(found, 'use equalsIgnoreCase() from @/lib/case-insensitive').toEqual([])
  })

  it('has no bare { contains, mode: "insensitive" } search', () => {
    const search = `where: { name: { contains: query, mode: 'insensitive' } }`
    const typed = `{ email: { contains: search, mode: 'insensitive' as const } }`
    expect(matches(search, BARE_INSENSITIVE_CONTAINS)).toHaveLength(1)
    expect(matches(typed, BARE_INSENSITIVE_CONTAINS)).toHaveLength(1)
    expect(matches(`{ name: containsIgnoreCase(query) }`, BARE_INSENSITIVE_CONTAINS)).toEqual([])

    const found: string[] = []
    for (const file of files) {
      const hits = matches(readFileSync(path.join(ROOT, file), 'utf8'), BARE_INSENSITIVE_CONTAINS)
      found.push(...hits.map((hit) => `${file}:${hit.line}: ${hit.text}`))
    }
    expect(found, 'use containsIgnoreCase() from @/lib/case-insensitive').toEqual([])
  })

  it('looks no user up by a username or an email address compared exactly', () => {
    const found: string[] = []
    for (const file of files) {
      const hits = matches(readFileSync(path.join(ROOT, file), 'utf8'), EXACT_ACCOUNT_LOOKUP)
      found.push(...hits.map((hit) => `${file}:${hit.line}: ${hit.text}`))
    }
    expect(found, 'use equalsIgnoreCase() from @/lib/case-insensitive').toEqual([])
  })

  it('has no stale entries in ALLOWED', () => {
    for (const [file, { count }] of Object.entries(ALLOWED)) {
      const hits = matches(readFileSync(path.join(ROOT, file), 'utf8'), BARE_INSENSITIVE_EQUALS)
      expect(hits.length, `${file}: update or remove its ALLOWED entry`).toBe(count)
    }
  })
})
