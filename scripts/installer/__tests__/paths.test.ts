import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..', '..', '..')
const SKIP = new Set(['node_modules', '.next', '.git', 'generated', 'dist', 'build', 'coverage'])

function sourceFiles(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full))
    else if (/\.(ts|tsx|mts|mjs|cjs|js)$/.test(entry)) found.push(full)
  }
  return found
}

/**
 * `new URL('..', import.meta.url).pathname` is percent-encoded: a checkout in
 * "My Projects/punt" gives "My%20Projects/punt", a directory that does not
 * exist. A file path must come from `fileURLToPath()`.
 */
describe('scripts find their files in a checkout path with a space', () => {
  const files = [
    ...['scripts', 'prisma', join('mcp', 'src')].flatMap((dir) => sourceFiles(join(ROOT, dir))),
    ...readdirSync(ROOT)
      .filter((entry) => /\.(ts|mts|mjs|cjs|js)$/.test(entry))
      .map((entry) => join(ROOT, entry)),
  ].filter((file) => !file.includes('__tests__'))

  it('looks at the scripts', () => {
    expect(files.map((file) => relative(ROOT, file))).toEqual(
      expect.arrayContaining([join('scripts', 'setup.ts'), join('scripts', 'check-deps.mjs')]),
    )
  })

  it('never takes a file path from the pathname of import.meta.url', () => {
    const offenders = files
      .filter((file) => {
        const text = readFileSync(file, 'utf-8')
        return (
          /new URL\([^)]*import\.meta\.url[^)]*\)\s*\.pathname/.test(text) ||
          /import\.meta\.url\s*\)?\s*\.pathname/.test(text) ||
          /import\.meta\.url\.(replace|slice|substring)\(/.test(text)
        )
      })
      .map((file) => relative(ROOT, file))
    expect(offenders).toEqual([])
  })
})
