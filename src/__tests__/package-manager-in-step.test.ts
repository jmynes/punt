import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'

/**
 * The documentation site is a package of its own with its own lockfile, and
 * both `packageManager` fields say which pnpm reads the lockfiles (CI, the
 * docs deployment, Railway, Corepack). They are changed by hand, one at a time.
 */
it('the app and the documentation site name the same pnpm version', () => {
  const packageManager = (file: string) =>
    JSON.parse(readFileSync(path.join(process.cwd(), file), 'utf8')).packageManager

  expect(packageManager('package.json')).toMatch(/^pnpm@\d+\.\d+\.\d+/)
  expect(packageManager('docs-site/package.json')).toBe(packageManager('package.json'))
})
