/**
 * Guard: client code must call the API through `apiFetch`, not `fetch`.
 *
 * `apiFetch` (src/lib/base-path.ts) prepends NEXT_PUBLIC_BASE_PATH and reports
 * 401 responses to the session-expiry handler. A bare `fetch('/api/...')`
 * breaks subpath deployments and leaves a tab with a rejected session sitting
 * on a UI whose requests all fail.
 *
 * This is a source scan, not a type check: it fails when a new bare `fetch(`
 * appears in the directories below. If the call is legitimate (another origin,
 * or the one request that must not go through the 401 handler), add it to
 * ALLOWED with the reason.
 */

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '../..')

/**
 * Client code: everything here runs in the browser. `src/app` is pages and
 * layouts; its API routes (server-only, free to use `fetch`) are skipped.
 */
const CLIENT_DIRS = ['src/hooks', 'src/components', 'src/lib/actions', 'src/stores', 'src/app']
const SERVER_DIRS = ['src/app/api']

/**
 * Other modules that run in the browser, listed one by one because the rest
 * of `src/lib` is mostly server-only code.
 */
const CLIENT_FILES = ['src/lib/session-expiry.ts', 'src/lib/data-provider/api-provider.ts']

/**
 * Bare `fetch(` calls that are meant to be bare. Key: file path, value: how
 * many are expected there and why.
 */
const ALLOWED: Record<string, { count: number; reason: string; pending?: boolean }> = {
  'src/lib/session-expiry.ts': {
    count: 1,
    reason:
      'the /api/auth/session probe that decides whether a 401 means the session is gone; ' +
      'sending it through apiFetch would feed its own answer back into the 401 handler',
  },
  // Not legitimate, only not converted yet: both files are being changed in
  // other open branches, and converting them here would conflict (PUNT-454
  // item 4). Convert the calls and remove each entry once those have merged.
  'src/components/keyboard-shortcuts.tsx': {
    count: 5,
    pending: true,
    reason: 'still to be converted to apiFetch (file changed in another open branch)',
  },
  'src/components/admin/user-list.tsx': {
    count: 1,
    pending: true,
    reason: 'still to be converted to apiFetch (file changed in another open branch)',
  },
}

/** `fetch(` as a call of the global: not `apiFetch(`, `refetch(`, `.fetch(` or `prefetch(`. */
const BARE_FETCH = /(?<![\w.$])fetch\s*\(/g

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || SERVER_DIRS.includes(relative)) continue
      files.push(...sourceFiles(relative))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      files.push(relative)
    }
  }
  return files
}

/** Source with comments blanked out, so documentation may mention fetch(). */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    .replace(
      /(^|[^:'"`\\])\/\/[^\n]*/g,
      (match, lead: string) => lead + ' '.repeat(match.length - lead.length),
    )
}

/** Lines (1-based) of bare fetch( calls in a file. */
function bareFetchLines(file: string): number[] {
  const source = withoutComments(readFileSync(path.join(ROOT, file), 'utf8'))
  const lines: number[] = []
  for (const match of source.matchAll(BARE_FETCH)) {
    lines.push(source.slice(0, match.index).split('\n').length)
  }
  return lines
}

const scanned = [...CLIENT_DIRS.flatMap(sourceFiles), ...CLIENT_FILES]

describe('client code calls the API through apiFetch', () => {
  it('scans the client directories', () => {
    // A wrong path would make the guard pass by scanning nothing
    expect(scanned.length).toBeGreaterThan(200)
    for (const known of [
      'src/hooks/queries/use-comments.ts',
      'src/components/board/column-menu.tsx',
      'src/lib/actions/delete-tickets.ts',
      'src/stores/board-store.ts',
      'src/app/(app)/page.tsx',
    ]) {
      expect(scanned).toContain(known)
    }
    expect(scanned.filter((file) => file.startsWith('src/app/api/'))).toEqual([])
  })

  it('recognises a bare fetch( and nothing else', () => {
    const count = (code: string) => [...withoutComments(code).matchAll(BARE_FETCH)].length
    expect(count("await fetch('/api/x')")).toBe(1)
    expect(count('const res = await fetch(\n  url,\n)')).toBe(1)
    expect(count('return fetch (url)')).toBe(1)
    expect(count("await apiFetch('/api/x')")).toBe(0)
    expect(count('query.refetch()')).toBe(0)
    expect(count('router.prefetch(href)')).toBe(0)
    expect(count('window.fetch(url)')).toBe(0)
    expect(count("// fetch('/api/x') would skip the 401 handler")).toBe(0)
    expect(count("/* fetch('/api/x') */ apiFetch('/api/x')")).toBe(0)
    expect(count("apiFetch('https://example.com/a//b') // then fetch(")).toBe(0)
  })

  it('has no bare fetch( outside the allow-list', () => {
    const offenders: string[] = []
    for (const file of scanned) {
      const lines = bareFetchLines(file)
      const allowed = ALLOWED[file]?.count ?? 0
      if (lines.length > allowed) {
        offenders.push(
          `${file}: line${lines.length > 1 ? 's' : ''} ${lines.join(', ')}` +
            (allowed > 0 ? ` (only ${allowed} allowed here)` : ''),
        )
      }
    }
    expect(
      offenders,
      'Use apiFetch from @/lib/base-path for same-origin requests ' +
        '(it adds the base path and reports 401s). If a bare fetch is intended, ' +
        'allow-list it in src/__tests__/no-bare-fetch.test.ts with the reason.',
    ).toEqual([])
  })

  it('keeps the allow-list honest', () => {
    // An entry that allows more calls than exist hides the next one that is
    // added. Entries marked `pending` may shrink as their files are converted.
    for (const [file, { count, pending }] of Object.entries(ALLOWED)) {
      expect(scanned, `${file} is allow-listed but not scanned`).toContain(file)
      if (!pending) {
        expect(bareFetchLines(file).length, `${file} allows ${count} bare fetch calls`).toBe(count)
      }
    }
  })
})
