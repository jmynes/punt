#!/usr/bin/env node
/**
 * Release helper script
 *
 * `main` is protected: a commit gets there only through a pull request that
 * passed CI. So a release takes two runs, both on an up-to-date `main`:
 *
 *   pnpm release patch|minor|major|<version>
 *     puts the new version in package.json on the branch chore/release-v<version>
 *     and pushes the branch. Open the pull request it names and merge it.
 *
 *   pnpm release tag
 *     after the merge: tags the commit on `main` with the version in its
 *     package.json and pushes the tag, which starts the release workflow.
 *
 * Examples:
 *   pnpm release 0.2.0
 *   pnpm release patch  # 0.1.0 -> 0.1.1
 *   pnpm release minor  # 0.1.0 -> 0.2.0
 *   pnpm release major  # 0.1.0 -> 1.0.0
 */

const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const path = require('node:path')

const root = path.join(__dirname, '..')
const packageJsonPath = path.join(root, 'package.json')

function readPackageJson() {
  return JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))
}

function parseVersion(version) {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/)
  if (!match) {
    throw new Error(`Invalid version: ${version}`)
  }
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function bumpVersion(current, type) {
  const v = parseVersion(current)

  switch (type) {
    case 'major':
      return `${v.major + 1}.0.0`
    case 'minor':
      return `${v.major}.${v.minor + 1}.0`
    case 'patch':
      return `${v.major}.${v.minor}.${v.patch + 1}`
    default:
      // An explicit version
      parseVersion(type)
      return type
  }
}

/** Run git, showing the command and its output. */
function run(...args) {
  console.log(`$ git ${args.join(' ')}`)
  execFileSync('git', args, { stdio: 'inherit', cwd: root })
}

/** Run git and return what it prints. */
function read(...args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: root }).trim()
}

/** Both steps start from the `main` that is on GitHub, without local changes. */
function requireCurrentMain() {
  if (read('status', '--porcelain', '--untracked-files=no') !== '') {
    throw new Error('There are uncommitted changes. Commit or stash them first.')
  }
  const branch = read('rev-parse', '--abbrev-ref', 'HEAD')
  if (branch !== 'main') {
    throw new Error(`Releases are made from the main branch. Currently on: ${branch}`)
  }
  run('fetch', '--quiet', '--tags', 'origin', 'main')
  if (read('rev-parse', 'HEAD') !== read('rev-parse', 'FETCH_HEAD')) {
    throw new Error('main is not the same as on GitHub. Run "git pull" first.')
  }
}

function requireNewTag(tag) {
  if (read('tag', '--list', tag) !== '') {
    throw new Error(`The tag ${tag} exists already.`)
  }
}

function prepare(input) {
  const packageJson = readPackageJson()
  const newVersion = bumpVersion(packageJson.version, input)
  requireCurrentMain()
  requireNewTag(`v${newVersion}`)

  console.log(`\nPreparing: ${packageJson.version} -> ${newVersion}\n`)
  const branch = `chore/release-v${newVersion}`
  const title = `chore(release): bump version to ${newVersion}`
  run('switch', '-c', branch)
  packageJson.version = newVersion
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)
  run('add', 'package.json')
  run('commit', '-m', title)
  run('push', '-u', 'origin', branch)
  run('switch', 'main')

  console.log('\nNothing is released yet. Next:')
  console.log(`  1. gh pr create --base main --head ${branch} --title "${title}" --body ""`)
  console.log('  2. Merge it once CI has passed.')
  console.log('  3. git pull && pnpm release tag')
}

function tagRelease() {
  requireCurrentMain()
  const { version } = readPackageJson()
  const tag = `v${version}`
  requireNewTag(tag)

  run('tag', '-a', tag, '-m', `Release ${tag}`)
  run('push', 'origin', tag)
  console.log(
    `\n${tag} is tagged and pushed. The release workflow now tests, builds and publishes it.`,
  )
}

function main() {
  const [input] = process.argv.slice(2)

  if (!input) {
    console.error('Usage: pnpm release <version|patch|minor|major>, then pnpm release tag')
    console.error(`Current version: ${readPackageJson().version}`)
    process.exit(1)
  }

  try {
    if (input === 'tag') tagRelease()
    else prepare(input)
  } catch (error) {
    console.error(`Error: ${error.message}`)
    process.exit(1)
  }
}

main()
