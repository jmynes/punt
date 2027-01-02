/**
 * PUNT Guided Installer
 *
 * Interactive setup script that walks users through:
 * 1. PostgreSQL detection and database creation
 * 2. Environment configuration (.env file)
 * 3. Dependency installation
 * 4. Prisma schema push and client generation
 * 5. Admin user creation
 *
 * Usage: pnpm run setup
 *
 * This file is the terminal side only. What to ask, what to write and what a
 * result means is decided by the pure functions in `scripts/installer/`, which
 * have tests. Three rules hold here:
 *
 * - Nothing runs with sudo, and no system file changes, except through the
 *   privilege gate (`scripts/installer/privilege.ts`): the exact commands are
 *   shown first and need an explicit yes. Express setup runs none of them.
 * - An existing `.env` is never replaced. At most the installer's own lines
 *   change, after a question, and AUTH_SECRET stays.
 * - Paths come from `fileURLToPath()`, so a checkout path with a space works.
 */

import { execSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { validateEmail, validatePasswordStrength, validateUsername } from './installer/account'
import {
  buildDatabaseUrl,
  type ConnectionFailure,
  classifyConnectionError,
  createDatabaseSql,
  createRoleSql,
  type DatabaseSettings,
  isValidHost,
  isValidIdentifier,
  isValidPort,
  planPgHbaUpdate,
  testDatabaseName,
} from './installer/database'
import {
  describeEnvChanges,
  hostTrust,
  planEnvFile,
  planTestEnvFile,
  readEnv,
} from './installer/env-file'
import { feedHiddenInput, parseYesNo } from './installer/input'
import { decideDatabaseStep, decideEnvUpdate, reusableDatabaseSettings } from './installer/plan'
import {
  type CommandResult,
  createPrivilegeGate,
  formatCommand,
  type PrivilegedCommand,
  type PrivilegeGate,
} from './installer/privilege'

// ---------------------------------------------------------------------------
// Terminal colors & formatting
// ---------------------------------------------------------------------------

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'
const BLUE = '\x1b[34m'
const CYAN = '\x1b[36m'

const fmt = {
  bold: (s: string) => `${BOLD}${s}${RESET}`,
  dim: (s: string) => `${DIM}${s}${RESET}`,
  red: (s: string) => `${RED}${s}${RESET}`,
  green: (s: string) => `${GREEN}${s}${RESET}`,
  yellow: (s: string) => `${YELLOW}${s}${RESET}`,
  blue: (s: string) => `${BLUE}${s}${RESET}`,
  cyan: (s: string) => `${CYAN}${s}${RESET}`,
  success: (s: string) => `${GREEN}${BOLD}${s}${RESET}`,
  error: (s: string) => `${RED}${BOLD}${s}${RESET}`,
  header: (s: string) => `${CYAN}${BOLD}${s}${RESET}`,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// fileURLToPath, not URL.pathname: the pathname is percent-encoded, so a
// checkout in "My Projects/punt" would give a directory that does not exist
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const isWindows = process.platform === 'win32'

function banner() {
  console.log('')
  console.log(fmt.header('  ========================================'))
  console.log(fmt.header('       PUNT - Guided Installer'))
  console.log(fmt.header('  ========================================'))
  console.log('')
}

function stepHeader(step: number, total: number, title: string) {
  console.log('')
  console.log(fmt.bold(`  Step ${step}/${total}: ${title}`))
  console.log(fmt.dim(`  ${'-'.repeat(40)}`))
}

function info(msg: string) {
  console.log(`  ${fmt.blue('i')} ${msg}`)
}

function success(msg: string) {
  console.log(`  ${fmt.green('+')} ${msg}`)
}

function warn(msg: string) {
  console.log(`  ${fmt.yellow('!')} ${msg}`)
}

function fail(msg: string) {
  console.log(`  ${fmt.red('x')} ${msg}`)
}

/** Print the error output of a command, indented and dimmed. */
function showOutput(text: string) {
  for (const line of text.split('\n')) {
    if (line.trim() !== '') console.log(`    ${fmt.dim(line)}`)
  }
}

/** Run a pnpm script in the project, printing its output. Returns true on success. */
function run(cmd: string): boolean {
  console.log(`  ${fmt.dim(`$ ${cmd}`)}`)
  try {
    execSync(cmd, { cwd: ROOT, stdio: 'inherit' })
    return true
  } catch {
    return false
  }
}

/**
 * Run a program without a shell and collect what it prints. Never throws: a
 * program that is missing or fails answers `ok: false` with the reason.
 */
function execCommand(command: PrivilegedCommand & { env?: Record<string, string> }): CommandResult {
  const [program, ...args] = command.argv
  const result = spawnSync(program, args, {
    cwd: ROOT,
    input: command.input,
    env: command.env ? { ...process.env, ...command.env } : process.env,
    stdio: command.interactive ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    encoding: 'utf-8',
  })
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? '',
    stderr: result.error ? result.error.message : (result.stderr ?? ''),
  }
}

/** Check if a command exists on the system PATH. */
function commandExists(cmd: string): boolean {
  return execCommand({ argv: [isWindows ? 'where' : 'which', cmd] }).ok
}

/** Terminal prompting. */
function createPrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  /** When true, askYesNo returns the default without prompting. */
  let autoAccept = false

  /** Input that arrived after the Enter of a hidden prompt (a paste of several lines) */
  let typedAhead = ''

  function question(text: string): Promise<string> {
    return new Promise((resolveAnswer) => {
      rl.question(text, resolveAnswer)
      if (typedAhead !== '') {
        const pending = typedAhead
        typedAhead = ''
        rl.write(pending)
      }
    })
  }

  async function ask(text: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue != null ? ` ${fmt.dim(`[${defaultValue}]`)}` : ''
    const answer = await question(`  ${fmt.cyan('?')} ${text}${suffix} `)
    return answer.trim() || defaultValue || ''
  }

  async function askUntilYesOrNo(text: string, defaultYes: boolean): Promise<boolean> {
    const label = defaultYes ? 'yes' : 'no'
    while (true) {
      const answer = await question(
        `  ${fmt.cyan('?')} ${text} ${fmt.dim('(yes/no)')} ${fmt.dim(`[${label}]`)} `,
      )
      const parsed = parseYesNo(answer, defaultYes)
      if (parsed !== null) return parsed
      warn('Please answer yes or no.')
    }
  }

  function askYesNo(text: string, defaultYes = true): Promise<boolean> {
    if (autoAccept) {
      const label = defaultYes ? 'yes' : 'no'
      console.log(
        `  ${fmt.cyan('?')} ${text} ${fmt.dim(`(yes/no)`)} ${fmt.dim(`[${label}]`)} ${label}`,
      )
      return Promise.resolve(defaultYes)
    }
    return askUntilYesOrNo(text, defaultYes)
  }

  /**
   * A question express setup never answers by itself, and whose default is
   * no: used before anything runs with sudo or changes the system.
   */
  function confirmExplicitly(text: string): Promise<boolean> {
    return askUntilYesOrNo(text, false)
  }

  function setAutoAccept(value: boolean) {
    autoAccept = value
  }

  /** Read a password without echoing (using raw mode). */
  function askPassword(text: string): Promise<string> {
    return new Promise((resolvePassword) => {
      const stdin = process.stdin
      const stdout = process.stdout

      stdout.write(`  ${fmt.cyan('?')} ${text} `)

      // If stdin is not a TTY (piped input), fall back to normal readline
      if (!stdin.isTTY) {
        rl.question('', (answer) => {
          resolvePassword(answer.trim())
        })
        return
      }

      // Save and remove all existing stdin listeners to prevent readline echo
      const savedListeners: Record<string, ((...args: unknown[]) => void)[]> = {}
      for (const event of ['data', 'keypress', 'readable']) {
        savedListeners[event] = (stdin.listeners(event) as ((...args: unknown[]) => void)[]).slice()
        stdin.removeAllListeners(event)
      }
      rl.pause()

      const raw = stdin.isRaw
      stdin.setRawMode(true)
      stdin.resume()

      let password = ''

      const cleanup = () => {
        stdin.setRawMode(raw ?? false)
        stdin.removeListener('data', onData)
        // Restore readline's listeners
        for (const [event, listeners] of Object.entries(savedListeners)) {
          for (const listener of listeners) {
            stdin.on(event, listener)
          }
        }
        rl.resume()
      }

      // One chunk can be a single key or, when pasting, a whole line with its
      // Enter: feedHiddenInput takes it apart character by character
      const onData = (data: Buffer | string) => {
        const step = feedHiddenInput(password, data.toString())
        password = step.value
        stdout.write(step.echo)
        if (step.status === 'pending') return

        cleanup()
        stdout.write('\n')
        if (step.status === 'cancelled') process.exit(1)
        typedAhead = step.rest
        resolvePassword(password)
      }

      stdin.on('data', onData)

      if (typedAhead !== '') {
        const pending = typedAhead
        typedAhead = ''
        onData(pending)
      }
    })
  }

  function close() {
    rl.close()
  }

  return { ask, askYesNo, confirmExplicitly, askPassword, setAutoAccept, close }
}

type Prompter = ReturnType<typeof createPrompter>

// ---------------------------------------------------------------------------
// PostgreSQL installation
// ---------------------------------------------------------------------------

function checkPostgres(): boolean {
  return commandExists('psql')
}

interface PgInstallMethod {
  manager: string
  install: string[]
  initdb?: string[]
  start?: string[]
}

/** Detect the system's package manager and return PostgreSQL install commands. */
function detectPgInstallMethod(): PgInstallMethod | null {
  // Windows
  if (isWindows) {
    if (commandExists('winget')) {
      return {
        manager: 'winget',
        install: ['winget', 'install', '-e', '--id', 'PostgreSQL.PostgreSQL.16'],
      }
    }
    if (commandExists('choco')) {
      return {
        manager: 'choco',
        install: ['choco', 'install', 'postgresql16', '--params', '/Password:postgres', '-y'],
      }
    }
    return null
  }

  // macOS
  if (process.platform === 'darwin') {
    if (commandExists('brew')) {
      return {
        manager: 'brew',
        install: ['brew', 'install', 'postgresql@16'],
        start: ['brew', 'services', 'start', 'postgresql@16'],
      }
    }
    return null
  }

  // Linux: check /etc/os-release for distro family, fall back to package manager detection
  let osRelease = ''
  try {
    osRelease = readFileSync('/etc/os-release', 'utf-8')
  } catch {
    // Not there: go by the package manager
  }
  const idLike = osRelease.match(/^ID_LIKE=(.*)$/m)?.[1]?.toLowerCase() ?? ''
  const id =
    osRelease
      .match(/^ID=(.*)$/m)?.[1]
      ?.replace(/"/g, '')
      .toLowerCase() ?? ''

  // Debian/Ubuntu family
  if (
    id === 'debian' ||
    id === 'ubuntu' ||
    idLike.includes('debian') ||
    idLike.includes('ubuntu') ||
    commandExists('apt')
  ) {
    return {
      manager: 'apt',
      install: ['sudo', 'apt', 'install', '-y', 'postgresql', 'postgresql-client'],
      start: ['sudo', 'systemctl', 'start', 'postgresql'],
    }
  }

  // Fedora/RHEL family
  if (
    id === 'fedora' ||
    id === 'rhel' ||
    id === 'centos' ||
    idLike.includes('fedora') ||
    idLike.includes('rhel') ||
    commandExists('dnf')
  ) {
    return {
      manager: 'dnf',
      install: ['sudo', 'dnf', 'install', '-y', 'postgresql-server', 'postgresql'],
      initdb: ['sudo', 'postgresql-setup', '--initdb'],
      start: ['sudo', 'systemctl', 'start', 'postgresql'],
    }
  }

  // Arch family
  if (id === 'arch' || idLike.includes('arch') || commandExists('pacman')) {
    return {
      manager: 'pacman',
      install: ['sudo', 'pacman', '-S', '--noconfirm', 'postgresql'],
      initdb: ['sudo', '-u', 'postgres', 'initdb', '-D', '/var/lib/postgres/data'],
      start: ['sudo', 'systemctl', 'start', 'postgresql'],
    }
  }

  return null
}

/** Install PostgreSQL with the detected package manager, if the user says yes to the commands. */
async function installPostgres(gate: PrivilegeGate): Promise<boolean> {
  const method = detectPgInstallMethod()

  if (!method) {
    // Can't detect package manager — print manual instructions
    fail('Could not detect a supported package manager.')
    console.log('')
    if (isWindows) {
      info('Install PostgreSQL using one of:')
      console.log(`    ${fmt.bold('winget install -e --id PostgreSQL.PostgreSQL.16')}`)
      console.log(`    ${fmt.bold('choco install postgresql16 -y')}`)
      console.log('')
      info('Or download the installer from:')
      console.log(`    ${fmt.bold('https://www.postgresql.org/download/windows/')}`)
    } else if (process.platform === 'darwin') {
      info('Install PostgreSQL using Homebrew:')
      console.log(`    ${fmt.bold('brew install postgresql@16')}`)
      console.log('')
      info('Or download from:')
      console.log(`    ${fmt.bold('https://www.postgresql.org/download/macosx/')}`)
    } else {
      info('Please install PostgreSQL manually:')
      console.log(`    ${fmt.bold('https://www.postgresql.org/download/')}`)
    }
    console.log('')
    info('After installing, re-run: pnpm run setup')
    return false
  }

  const install: PrivilegedCommand = { argv: method.install, interactive: true }
  const initdb: PrivilegedCommand | undefined = method.initdb && {
    argv: method.initdb,
    interactive: true,
  }
  const start: PrivilegedCommand | undefined = method.start && {
    argv: method.start,
    interactive: true,
  }
  const commands = [install, initdb, start].filter((command) => command !== undefined)

  const approval = await gate.request(
    `PostgreSQL can be installed with ${method.manager}.`,
    commands,
  )
  if (!approval) {
    console.log('')
    info('Install PostgreSQL, then re-run: pnpm run setup')
    return false
  }

  info('Installing PostgreSQL...')
  if (!approval.run(install).ok) {
    console.log('')
    fail('Installation failed. This is usually due to missing permissions or network issues.')
    info('Try running the install command manually:')
    console.log(`    ${fmt.bold(formatCommand(install))}`)
    console.log('')
    info('After installing, re-run: pnpm run setup')
    return false
  }

  // Run initdb if needed (Fedora/Arch)
  if (initdb) {
    info('Initializing database cluster...')
    if (!approval.run(initdb).ok) {
      warn('initdb failed — the cluster may already be initialized. Continuing...')
    }
  }

  // Start the service (not all platforms need this — e.g., winget/choco installers start it automatically)
  if (start) {
    info('Starting PostgreSQL service...')
    if (!approval.run(start).ok) {
      warn('Could not start PostgreSQL service.')
      info('Try starting it manually:')
      console.log(`    ${fmt.bold(formatCommand(start))}`)
      console.log('')
      info('After starting, re-run: pnpm run setup')
      return false
    }
  }

  // Verify psql is now available
  if (!checkPostgres()) {
    fail('PostgreSQL was installed but psql is still not on your PATH.')
    if (isWindows) {
      info('You may need to add PostgreSQL to your PATH:')
      console.log(`    ${fmt.dim('C:\\Program Files\\PostgreSQL\\16\\bin')}`)
      info('Then open a new terminal and re-run: pnpm run setup')
    } else {
      info('You may need to open a new terminal or add PostgreSQL to your PATH.')
      info('After fixing, re-run: pnpm run setup')
    }
    return false
  }

  success('PostgreSQL installed and running.')
  return true
}

// ---------------------------------------------------------------------------
// Database: role, databases, password sign-in
// ---------------------------------------------------------------------------

/** Run SQL as the installer's role, over TCP with its password. Needs no privilege. */
function psqlAsRole(settings: DatabaseSettings, database: string, sql: string): CommandResult {
  return execCommand({
    argv: [
      'psql',
      '-X',
      '-w', // never stop to ask for a password
      '-h',
      settings.host,
      '-p',
      settings.port,
      '-U',
      settings.user,
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-tAc',
      sql,
    ],
    env: { PGPASSWORD: settings.password, PGCONNECT_TIMEOUT: '10', LC_MESSAGES: 'C' },
  })
}

/** SQL as the postgres superuser of this machine. Only ever run through the privilege gate. */
function superuserPsql(settings: DatabaseSettings, ...args: string[]): string[] {
  const port = settings.port === '5432' ? [] : ['-p', settings.port]
  return ['sudo', '-u', 'postgres', 'psql', '-X', ...port, '-v', 'ON_ERROR_STOP=1', ...args]
}

function signIn(settings: DatabaseSettings): { access: 'ok' | ConnectionFailure; error: string } {
  const result = psqlAsRole(settings, 'postgres', 'SELECT 1')
  if (result.ok) return { access: 'ok', error: '' }
  return { access: classifyConnectionError(result.stderr), error: result.stderr.trim() }
}

/** True when the role can open the database. No name goes into SQL. */
function databaseExists(settings: DatabaseSettings, database: string): boolean {
  return psqlAsRole(settings, database, 'SELECT 1').ok
}

function pause(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms))
}

/** How to allow password sign-in by hand, for when the installer does not do it. */
function printPgHbaInstructions(settings: DatabaseSettings) {
  info('To allow password sign-in yourself:')
  console.log(
    `    1. Find the file:  ${fmt.bold(formatCommand({ argv: superuserPsql(settings, '-tAc', 'SHOW hba_file') }))}`,
  )
  console.log(
    '    2. In it, on the lines that start with "host", change the method "ident" to "scram-sha-256"',
  )
  console.log(
    `    3. Reload:         ${fmt.bold(formatCommand({ argv: superuserPsql(settings, '-c', 'SELECT pg_reload_conf()') }))}`,
  )
}

/**
 * pg_hba.conf asks for ident on TCP connections (the default on Fedora/RHEL),
 * so no password is accepted. Offer to change those lines to scram-sha-256.
 * Reading the file and changing it are two separate questions; the second
 * shows the exact lines.
 *
 * @returns true when the file was changed and PostgreSQL reloaded
 */
async function allowPasswordSignIn(
  settings: DatabaseSettings,
  gate: PrivilegeGate,
): Promise<boolean> {
  const showPath: PrivilegedCommand = { argv: superuserPsql(settings, '-tAc', 'SHOW hba_file') }
  const readFile: PrivilegedCommand = {
    argv: superuserPsql(settings, '-tAc', "SELECT pg_read_file(current_setting('hba_file'))"),
  }

  const look = await gate.request(
    'PostgreSQL does not accept password sign-in over TCP: pg_hba.conf asks for "ident". ' +
      'Prisma and the app sign in with a password. Looking at the file needs the postgres superuser.',
    [showPath, readFile],
  )
  if (!look) {
    printPgHbaInstructions(settings)
    return false
  }

  const path = look.run(showPath)
  const content = look.run(readFile)
  const hbaPath = path.stdout.trim()
  if (!path.ok || !content.ok || !/^\/[\w./-]+$/.test(hbaPath)) {
    fail('Could not read pg_hba.conf.')
    showOutput(path.stderr || content.stderr || `Unexpected path: ${hbaPath}`)
    printPgHbaInstructions(settings)
    return false
  }

  // psql ends its output with one newline of its own
  const plan = planPgHbaUpdate(content.stdout.replace(/\n$/, ''))
  if (plan.changes.length === 0) {
    warn(`No "host" line of ${hbaPath} uses ident: the installer has nothing to change there.`)
    return false
  }

  console.log('')
  info(`Lines of ${fmt.bold(hbaPath)} that would change:`)
  for (const change of plan.changes) {
    console.log(`    line ${change.line}:`)
    console.log(`      ${fmt.red(`- ${change.before}`)}`)
    console.log(`      ${fmt.green(`+ ${change.after}`)}`)
  }

  const backup: PrivilegedCommand = {
    argv: ['sudo', 'cp', '-p', hbaPath, `${hbaPath}.punt-backup`],
  }
  const write: PrivilegedCommand = {
    argv: ['sudo', 'tee', hbaPath],
    input: plan.updated,
    inputDescription: 'the file with only the lines above changed',
  }
  const reload: PrivilegedCommand = {
    argv: superuserPsql(settings, '-c', 'SELECT pg_reload_conf()'),
  }

  const change = await gate.request(
    `Changing ${hbaPath} (a copy is kept as ${hbaPath}.punt-backup) and reloading PostgreSQL:`,
    [backup, write, reload],
  )
  if (!change) {
    printPgHbaInstructions(settings)
    return false
  }

  for (const [command, what] of [
    [backup, 'copy pg_hba.conf'],
    [write, 'write pg_hba.conf'],
    [reload, 'reload PostgreSQL'],
  ] as const) {
    const result = change.run(command)
    if (!result.ok) {
      fail(`Could not ${what}.`)
      showOutput(result.stderr)
      info(`The step that failed: ${formatCommand(command)}`)
      return false
    }
  }

  success('pg_hba.conf now uses scram-sha-256 on its host lines; PostgreSQL reloaded.')
  return true
}

/**
 * Make sure the role can sign in with its password and that the databases
 * exist. Whatever the role can do itself is done over its own connection,
 * with no privilege. Only when that is not enough does the installer offer
 * to use the postgres superuser, through the gate.
 *
 * @returns true when the role can sign in and the main database exists
 */
async function ensureDatabases(
  settings: DatabaseSettings,
  databases: string[],
  gate: PrivilegeGate,
  issues: string[],
): Promise<boolean> {
  const address = `${settings.host}:${settings.port}`
  let { access, error } = signIn(settings)
  const step = decideDatabaseStep(access, { settings, platform: process.platform })

  if (step === 'unreachable') {
    fail(`No PostgreSQL server answers at ${address}.`)
    showOutput(error)
    info('Start PostgreSQL (on most Linux systems: sudo systemctl start postgresql),')
    info('then re-run: pnpm run setup')
    issues.push(`PostgreSQL is not reachable at ${address}`)
    return false
  }

  if (step === 'manual') {
    fail(`Could not sign in to PostgreSQL at ${address} as "${settings.user}".`)
    showOutput(error)
    info('Create the role and the database on that server, then re-run: pnpm run setup')
    console.log(fmt.dim(`    CREATE USER "${settings.user}" WITH PASSWORD '...' CREATEDB;`))
    for (const database of databases) {
      console.log(fmt.dim(`    CREATE DATABASE "${database}" OWNER "${settings.user}";`))
    }
    issues.push(`The role "${settings.user}" cannot sign in at ${address}`)
    return false
  }

  if (step === 'superuser') {
    info(`"${settings.user}" cannot sign in at ${address} yet:`)
    showOutput(error)
    let ranSomething = false

    // ident is refused before any password is looked at, so it comes first:
    // only afterwards can the server say whether the role exists
    if (access === 'ident' && (await allowPasswordSignIn(settings, gate))) {
      ranSomething = true
      // The reload is a signal: give the server a moment to read the file
      for (let attempt = 0; attempt < 10; attempt++) {
        ;({ access, error } = signIn(settings))
        if (access !== 'ident') break
        await pause(300)
      }
    }

    if (access === 'rejected') {
      const roleCheck: PrivilegedCommand = {
        argv: superuserPsql(
          settings,
          '-tAc',
          `SELECT 1 FROM pg_roles WHERE rolname='${settings.user}'`,
        ),
      }
      const roleCreate: PrivilegedCommand = {
        argv: superuserPsql(settings),
        input: createRoleSql(settings.user, settings.password),
        inputDescription: `CREATE USER "${settings.user}" WITH PASSWORD '<the password you entered>' CREATEDB;`,
      }
      const perDatabase = databases.map((database) => ({
        database,
        check: {
          argv: superuserPsql(
            settings,
            '-tAc',
            `SELECT 1 FROM pg_database WHERE datname='${database}'`,
          ),
        } satisfies PrivilegedCommand,
        create: {
          argv: superuserPsql(settings, '-c', createDatabaseSql(database, settings.user)),
        } satisfies PrivilegedCommand,
      }))

      const approval = await gate.request(
        `PostgreSQL refused "${settings.user}" or its password. If the role does not exist yet, ` +
          'the PostgreSQL superuser (postgres) can create it and its database. ' +
          'A CREATE command is run only when the check before it finds nothing.',
        [roleCheck, roleCreate, ...perDatabase.flatMap(({ check, create }) => [check, create])],
      )

      if (approval) {
        ranSomething = true
        const role = approval.run(roleCheck)
        if (!role.ok) {
          fail('Could not ask PostgreSQL as the postgres superuser.')
          showOutput(role.stderr)
          issues.push(
            'The PostgreSQL superuser could not be used; role and database were not created',
          )
          return false
        }
        if (role.stdout.includes('1')) {
          success(`Role "${settings.user}" already exists.`)
        } else {
          const created = approval.run(roleCreate)
          if (created.ok) {
            success(`Role "${settings.user}" created.`)
          } else {
            fail(`Could not create the role "${settings.user}".`)
            showOutput(created.stderr)
          }
        }

        for (const { database, check, create } of perDatabase) {
          if (approval.run(check).stdout.includes('1')) {
            success(`Database "${database}" already exists.`)
            continue
          }
          const created = approval.run(create)
          if (created.ok) {
            success(`Database "${database}" created.`)
          } else {
            fail(`Could not create the database "${database}".`)
            showOutput(created.stderr)
          }
        }
        ;({ access, error } = signIn(settings))
      }
    }

    if (access !== 'ok') {
      if (ranSomething) {
        fail(`"${settings.user}" still cannot sign in at ${address}.`)
        showOutput(error)
        if (access === 'rejected') {
          info('The role exists, so the password entered here is not its password.')
          info('The installer does not change the password of an existing role.')
        }
      } else if (access === 'no-hba-entry') {
        info('pg_hba.conf has no line that lets this role in over TCP. Add one, for example:')
        console.log(fmt.dim('    host  all  all  127.0.0.1/32  scram-sha-256'))
        console.log(fmt.dim('    host  all  all  ::1/128       scram-sha-256'))
        printPgHbaInstructions(settings)
      }
      issues.push(
        `The role "${settings.user}" cannot sign in at ${address} yet: ` +
          'see the steps printed under "Database Setup", then run "pnpm run setup" again',
      )
      return false
    }
  }

  // The role can sign in: the rest needs no privilege
  success(`Signed in to PostgreSQL at ${address} as "${settings.user}".`)
  const missing: string[] = []
  for (const database of databases) {
    if (databaseExists(settings, database)) {
      success(`Database "${database}" exists.`)
      continue
    }
    if (!isValidIdentifier(database)) {
      // A name from an existing .env that the installer will not put into SQL
      warn(`The database "${database}" does not exist, and its name is not a plain identifier.`)
      missing.push(database)
      continue
    }
    const created = psqlAsRole(settings, 'postgres', createDatabaseSql(database))
    if (created.ok) {
      success(`Database "${database}" created.`)
    } else {
      warn(`"${settings.user}" could not create the database "${database}":`)
      showOutput(created.stderr)
      missing.push(database)
    }
  }

  if (missing.length > 0) {
    // Only for plain names on this machine (decideDatabaseStep checks both)
    const canUseSuperuser =
      decideDatabaseStep('rejected', { settings, platform: process.platform }) === 'superuser'
    const commands = canUseSuperuser
      ? missing.map(
          (database): PrivilegedCommand => ({
            argv: superuserPsql(settings, '-c', createDatabaseSql(database, settings.user)),
          }),
        )
      : []
    const approval = canUseSuperuser
      ? await gate.request(
          'The postgres superuser can create the database for that role.',
          commands,
        )
      : null
    if (!canUseSuperuser) {
      info('Create it on that server, for example:')
      for (const database of missing) {
        console.log(fmt.dim(`    CREATE DATABASE "${database.replace(/"/g, '""')}";`))
      }
    }
    for (const [index, database] of missing.entries()) {
      const created = approval ? approval.run(commands[index]) : null
      if (created?.ok) {
        success(`Database "${database}" created.`)
      } else {
        if (created) showOutput(created.stderr)
        issues.push(`The database "${database}" does not exist yet`)
      }
    }
  }

  return databaseExists(settings, databases[0])
}

/** Ask for the database settings, each checked as it is entered. */
async function askDatabaseSettings(prompt: Prompter): Promise<DatabaseSettings | null> {
  const user = await prompt.ask('PostgreSQL username:', 'punt')
  if (!isValidIdentifier(user)) {
    fail(
      `Invalid username "${user}". Must start with a letter or underscore, contain only alphanumerics/underscores, and be at most 63 characters.`,
    )
    return null
  }

  const password = (await prompt.askPassword('PostgreSQL password (default: punt):')) || 'punt'
  const host = await prompt.ask('PostgreSQL host:', 'localhost')
  if (!isValidHost(host)) {
    fail(
      `Invalid host "${host}". Must contain only alphanumeric characters, dots, hyphens, and underscores.`,
    )
    return null
  }
  const port = await prompt.ask('PostgreSQL port:', '5432')
  if (!isValidPort(port)) {
    fail(`Invalid port "${port}". Must be a number between 1 and 65535.`)
    return null
  }
  const database = await prompt.ask('Database name:', 'punt')
  if (!isValidIdentifier(database)) {
    fail(
      `Invalid database name "${database}". Must start with a letter or underscore, contain only alphanumerics/underscores, and be at most 63 characters.`,
    )
    return null
  }

  return { user, password, host, port, database }
}

// ---------------------------------------------------------------------------
// .env
// ---------------------------------------------------------------------------

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf-8') : null
}

function generateAuthSecret(): string {
  return randomBytes(32).toString('base64')
}

/**
 * Write or update `.env` for this run. An existing file is only edited line
 * by line, after showing which lines; AUTH_SECRET and every line the
 * installer does not own stay as they are.
 *
 * @returns `applied`: false when the file was left saying something else than
 * this run chose; `trustHostSet`: true when AUTH_TRUST_HOST=true was written
 */
async function configureEnvFile(
  prompt: Prompter,
  options: { mode: 'full' | 'demo'; databaseUrl?: string; express: boolean },
  issues: string[],
): Promise<{ applied: boolean; trustHostSet: boolean }> {
  const envPath = join(ROOT, '.env')
  const existing = readIfExists(envPath)
  const plan = planEnvFile({
    mode: options.mode,
    existing,
    template: readIfExists(join(ROOT, '.env.example')),
    databaseUrl: options.databaseUrl,
    generateSecret: generateAuthSecret,
  })
  const decision = decideEnvUpdate({ express: options.express, existing, changes: plan.changes })

  if (decision === 'write') {
    writeFileSync(envPath, plan.content, { encoding: 'utf-8', mode: 0o600 })
    success(options.mode === 'demo' ? 'Wrote .env for demo mode.' : 'Wrote .env file.')
    info('AUTH_SECRET generated.')
    return { applied: true, trustHostSet: plan.trustHost === 'set' }
  }

  if (decision === 'unchanged') {
    success(
      plan.changes.length === 0
        ? '.env already has these settings: left as it is.'
        : '.env already has the database settings: left as it is.',
    )
    return { applied: true, trustHostSet: false }
  }

  info('.env already exists. These lines differ from what this run chose:')
  for (const line of describeEnvChanges(plan.changes)) {
    console.log(`    ${line}`)
  }
  if (plan.authSecret === 'kept') {
    info('AUTH_SECRET and every other line stay as they are.')
  }

  const update =
    decision === 'update' ||
    (decision === 'ask' && (await prompt.askYesNo('Update these lines in .env?', true)))
  if (update) {
    writeFileSync(envPath, plan.content, { encoding: 'utf-8', mode: 0o600 })
    success(`Updated .env (${plan.changes.map((change) => change.key).join(', ')}).`)
    return { applied: true, trustHostSet: plan.trustHost === 'set' }
  }

  warn('Keeping .env as it is.')
  if (options.mode === 'demo') {
    info('Demo mode is on only when .env has NEXT_PUBLIC_DEMO_MODE=true.')
  } else {
    info(
      'The app and the steps below use the DATABASE_URL in .env, not the database entered above.',
    )
    issues.push(
      '.env was kept and names a different database than the one entered: change DATABASE_URL ' +
        `in .env, or run "pnpm run setup" again ${options.express ? 'without express setup' : 'and let it update that line'}`,
    )
  }
  return { applied: false, trustHostSet: false }
}

/** Tell the tests where their database is, without touching the tracked `.env.test`. */
function configureTestEnv(testDatabaseUrl: string) {
  const plan = planTestEnvFile({
    envTest: readIfExists(join(ROOT, '.env.test')),
    envTestLocal: readIfExists(join(ROOT, '.env.test.local')),
    testDatabaseUrl,
  })
  if (plan === null) {
    info('The test configuration already names the test database.')
    return
  }
  writeFileSync(join(ROOT, plan.file), plan.content, { encoding: 'utf-8', mode: 0o600 })
  success(
    `Wrote the test database URL to ${plan.file} (not tracked by git; .env.test is unchanged).`,
  )
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  banner()

  const prompt = createPrompter()
  const issues: string[] = []
  const TOTAL_STEPS = 6

  info(`Platform: ${fmt.bold(process.platform)}`)
  info(`Project root: ${fmt.dim(ROOT)}`)

  // ----------------------------------------------------------
  // Ask about demo mode first
  // ----------------------------------------------------------
  console.log('')
  const wantDemo = await prompt.askYesNo(
    'Would you like to set up in demo mode (no database required)?',
    false,
  )

  if (wantDemo) {
    await setupDemoMode(prompt)
    prompt.close()
    return 0
  }

  // ----------------------------------------------------------
  // Express vs custom setup
  // ----------------------------------------------------------
  console.log('')
  info('Express setup uses standard defaults (recommended for most users).')
  info("You'll provide database and admin credentials — everything else is automatic.")
  info('It never runs a command with sudo: where one is needed, it prints it for you to run.')
  const express = await prompt.askYesNo('Use express setup?', true)
  if (express) {
    prompt.setAutoAccept(true)
  }

  const gate = createPrivilegeGate({
    express,
    confirm: prompt.confirmExplicitly,
    exec: execCommand,
    print: (line) => console.log(line === '' ? '' : `  ${fmt.yellow('!')} ${line}`),
  })

  // ----------------------------------------------------------
  // Step 1: Detect PostgreSQL
  // ----------------------------------------------------------
  stepHeader(1, TOTAL_STEPS, 'PostgreSQL Detection')

  if (checkPostgres()) {
    const version = execCommand({ argv: ['psql', '--version'] }).stdout.trim()
    success(`PostgreSQL found: ${version}`)
  } else {
    warn('PostgreSQL (psql) not found on your PATH.')
    const installed = await installPostgres(gate)
    if (!installed) {
      prompt.close()
      return 1
    }
  }

  // ----------------------------------------------------------
  // Step 2: Database setup
  // ----------------------------------------------------------
  stepHeader(2, TOTAL_STEPS, 'Database Setup')

  // A .env from an earlier run already says which database to use
  const existingEnv = readIfExists(join(ROOT, '.env'))
  let settings = reusableDatabaseSettings(existingEnv)
  let databaseUrl: string | undefined
  if (settings !== null) {
    info(
      `.env already names a database: "${settings.database}" at ${settings.host}:${settings.port}, user "${settings.user}".`,
    )
    if (await prompt.askYesNo('Use the database settings of the existing .env?', true)) {
      // The URL as it is written there, query parameters included
      databaseUrl = readEnv(existingEnv ?? '').DATABASE_URL
    } else {
      settings = null
    }
  }
  if (settings === null) {
    settings = await askDatabaseSettings(prompt)
    if (settings === null) {
      prompt.close()
      return 1
    }
    databaseUrl = buildDatabaseUrl(settings)
  }

  const wantTestDb = await prompt.askYesNo('Create a test database (for running tests)?', true)
  const testDbName = testDatabaseName(settings.database)
  const canNameTestDb = isValidIdentifier(testDbName)
  if (wantTestDb && !canNameTestDb) {
    warn(`"${testDbName}" is too long for a database name: no test database is created.`)
  }
  const databases =
    wantTestDb && canNameTestDb ? [settings.database, testDbName] : [settings.database]

  const databaseReady = await ensureDatabases(settings, databases, gate, issues)

  // ----------------------------------------------------------
  // Step 3: Generate .env
  // ----------------------------------------------------------
  stepHeader(3, TOTAL_STEPS, 'Environment Configuration')

  const envResult = await configureEnvFile(prompt, { mode: 'full', databaseUrl, express }, issues)
  const trustHostSet = envResult.trustHostSet

  if (databases.length > 1) {
    configureTestEnv(buildDatabaseUrl({ ...settings, database: testDbName }))
  }

  // ----------------------------------------------------------
  // Step 4: Install dependencies
  // ----------------------------------------------------------
  stepHeader(4, TOTAL_STEPS, 'Install Dependencies')

  const nodeModulesExist = existsSync(join(ROOT, 'node_modules'))
  if (nodeModulesExist) {
    info('node_modules already exists.')
    const reinstall = await prompt.askYesNo('Re-install dependencies?', false)
    if (reinstall) {
      if (run('pnpm install')) {
        success('Dependencies installed.')
      } else {
        fail('Failed to install dependencies. Please run "pnpm install" manually.')
        issues.push('Dependency installation failed — run "pnpm install" manually')
      }
    } else {
      info('Skipping dependency installation.')
    }
  } else {
    info('Installing dependencies...')
    if (run('pnpm install')) {
      success('Dependencies installed.')
    } else {
      fail('Failed to install dependencies. Please run "pnpm install" manually.')
      issues.push('Dependency installation failed — run "pnpm install" manually')
    }
  }

  // ----------------------------------------------------------
  // Step 5: Prisma setup
  // ----------------------------------------------------------
  stepHeader(5, TOTAL_STEPS, 'Database Schema Setup')

  info('Generating Prisma client...')
  const genOk = run('pnpm db:generate')
  if (genOk) {
    success('Prisma client generated.')
  } else {
    fail('Failed to generate Prisma client.')
    info('You can retry manually: pnpm db:generate')
    issues.push('Prisma client generation failed — run "pnpm db:generate" manually')
  }

  let schemaReady = false
  if (!databaseReady) {
    warn('The database is not ready (see step 2): the schema was not pushed.')
  } else {
    info('Pushing schema to database...')
    schemaReady = run('pnpm db:push')
    if (schemaReady) {
      success('Database schema pushed.')
    } else {
      fail('Failed to push schema to database.')
      info('Check your DATABASE_URL in .env and ensure PostgreSQL is running.')
      info('You can retry manually: pnpm db:push')
      issues.push('Database schema push failed — run "pnpm db:push" manually')
    }
  }

  // ----------------------------------------------------------
  // Step 6: Create admin user
  // ----------------------------------------------------------
  stepHeader(6, TOTAL_STEPS, 'Create Admin User')

  if (!schemaReady) {
    warn('No admin user can be created before the database has its schema.')
    if (databaseReady) {
      issues.push('No admin user was created — run "pnpm run setup" again after "pnpm db:push"')
    }
  } else {
    await createAdminUser(prompt, issues)
  }

  // ----------------------------------------------------------
  // Done
  // ----------------------------------------------------------
  printCompletionBanner(issues, databaseReady, trustHostSet)
  prompt.close()
  return databaseReady ? 0 : 1
}

async function setupDemoMode(prompt: Prompter) {
  stepHeader(1, 3, 'Demo Mode Configuration')

  const demoIssues: string[] = []
  const demoOn = (await configureEnvFile(prompt, { mode: 'demo', express: false }, demoIssues))
    .applied

  stepHeader(2, 3, 'Install Dependencies')

  const nodeModulesExist = existsSync(join(ROOT, 'node_modules'))
  if (nodeModulesExist) {
    info('node_modules already exists.')
    const reinstall = await prompt.askYesNo('Re-install dependencies?', false)
    if (reinstall) {
      run('pnpm install')
    } else {
      info('Skipping dependency installation.')
    }
  } else {
    info('Installing dependencies...')
    run('pnpm install')
  }
  success('Dependencies ready.')

  stepHeader(3, 3, 'Generate Prisma Client')
  info('Generating Prisma client (needed even in demo mode for type definitions)...')
  const genOk = run('pnpm db:generate')
  if (genOk) {
    success('Prisma client generated.')
  } else {
    fail('Failed to generate Prisma client.')
    info('You can retry manually: pnpm db:generate')
  }

  console.log('')
  if (demoOn) {
    console.log(fmt.success('  ========================================'))
    console.log(fmt.success('       Demo Mode Setup Complete!'))
    console.log(fmt.success('  ========================================'))
  } else {
    console.log(fmt.yellow('  ========================================'))
    console.log(fmt.yellow('    Demo mode is NOT on: .env was kept'))
    console.log(fmt.yellow('  ========================================'))
  }
  console.log('')
  info(`Start the dev server:  ${fmt.bold('pnpm dev')}`)
  info(`Then open:             ${fmt.bold('http://localhost:3000')}`)
  console.log('')
  info('Development:')
  console.log(`    ${fmt.dim('pnpm dev')}             Start dev server`)
  console.log(`    ${fmt.dim('pnpm test')}            Run tests`)
  console.log(`    ${fmt.dim('pnpm lint')}            Check for lint issues`)
  console.log('')
  info('Production (recommended — significantly faster):')
  console.log(`    ${fmt.dim('pnpm build')}           Build for production`)
  console.log(`    ${fmt.dim('pnpm start')}           Start production server`)
  console.log('')
  if (demoOn) {
    info("Demo mode stores all data in your browser's localStorage.")
    info('No database connection is needed.')
    console.log('')
  }
}

/**
 * Create the first administrator. The database is asked about each answer as
 * soon as it is given: a username that is taken is refused before anything
 * else is typed, not after the password has been entered twice.
 */
async function createAdminUser(prompt: Prompter, issues: string[]) {
  // Prisma 7 does not read .env itself; load the file this setup just wrote.
  // No override: a DATABASE_URL already in the shell wins, exactly as it does
  // for the `pnpm db:push` step above, so both steps hit the same database.
  const { config: loadEnv } = await import('dotenv')
  loadEnv({ path: join(ROOT, '.env'), quiet: true })
  const bcrypt = await import('bcryptjs')
  const { createPrismaClient } = await import('../src/lib/prisma-client')
  const { equalsIgnoreCase } = await import('../src/lib/case-insensitive')
  const prisma = createPrismaClient()

  let username = ''
  let displayName = ''

  try {
    const admins = await prisma.user.count({ where: { isSystemAdmin: true, isActive: true } })
    if (admins > 0) {
      info(
        admins === 1
          ? 'This database already has an administrator.'
          : `This database already has ${admins} administrators.`,
      )
    }
    const wantAdmin = await prompt.askYesNo(
      admins > 0 ? 'Create another admin user?' : 'Create an admin user now?',
      admins === 0,
    )
    if (!wantAdmin) {
      info('Skipping admin user creation.')
      info(
        'You can create one later: pnpm db:seed --username <user> --password <pass> --name <name>',
      )
      return
    }

    // Collect username
    let offeredSkip = false
    while (true) {
      username = await prompt.ask('Admin username (3-30 chars, alphanumeric/-/_):')
      if (!username) {
        if (offeredSkip) {
          info('Skipping admin user creation.')
          return
        }
        warn('Username is required.')
        continue
      }
      const validation = validateUsername(username)
      if (!validation.valid) {
        warn(validation.error ?? 'Invalid username.')
        continue
      }
      const taken = await prisma.user.findFirst({
        where: { username: equalsIgnoreCase(username) },
        select: { username: true },
      })
      if (taken) {
        warn(`The username "${taken.username}" is already taken.`)
        info('Enter another one, or press Enter to go on without creating an admin user.')
        offeredSkip = true
        continue
      }
      break
    }

    // Collect display name
    while (true) {
      displayName = await prompt.ask('Display name:', username)
      if (!displayName) {
        warn('Display name is required.')
        continue
      }
      break
    }

    // Collect email (optional)
    let email: string | null = null
    const emailInput = await prompt.ask('Email (optional, press Enter to skip):')
    if (emailInput) {
      if (!validateEmail(emailInput)) {
        warn('Invalid email format. Skipping email.')
      } else if (
        // Addresses are unique regardless of case
        await prisma.user.findFirst({
          where: { email: equalsIgnoreCase(emailInput) },
          select: { id: true },
        })
      ) {
        warn(`Email "${emailInput}" is already in use. Creating user without email.`)
      } else {
        email = emailInput
      }
    }

    // Collect password
    let password = ''
    while (true) {
      password = await prompt.askPassword('Password (min 12 chars, 1 upper, 1 lower, 1 number):')
      if (!password) {
        warn('Password is required.')
        continue
      }
      const validation = validatePasswordStrength(password)
      if (!validation.valid) {
        for (const err of validation.errors) {
          warn(err)
        }
        continue
      }

      const confirm = await prompt.askPassword('Confirm password:')
      if (password !== confirm) {
        warn('Passwords do not match. Try again.')
        continue
      }
      break
    }

    info('Creating admin user...')
    const passwordHash = await bcrypt.hash(password, 12)

    const user = await prisma.user.create({
      data: {
        username,
        name: displayName,
        email,
        passwordHash,
        isSystemAdmin: true,
        isActive: true,
      },
    })

    success('Admin user created successfully!')
    console.log('')
    console.log(`    Username: ${fmt.bold(user.username)}`)
    console.log(`    Name:     ${user.name}`)
    if (user.email) {
      console.log(`    Email:    ${user.email}`)
    }
    console.log(`    Role:     ${fmt.green('System Administrator')}`)
    console.log('')
  } catch (err) {
    fail('Failed to create admin user.')
    // P2002: another process created the same username (in any case) or email
    // between the checks above and the insert
    if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2002') {
      console.log(`    ${fmt.dim('That username or email is already taken.')}`)
    } else if (err instanceof Error) {
      console.log(`    ${fmt.dim(err.message)}`)
    }
    console.log('')
    info('You can create an admin user later:')
    console.log(
      fmt.dim(
        `    pnpm db:seed --username ${username || '<user>'} --password <password> --name "${displayName || '<name>'}"`,
      ),
    )
    issues.push('No admin user was created — see the error under "Create Admin User"')
  } finally {
    await prisma.$disconnect()
  }
}

function printCompletionBanner(issues: string[], databaseReady: boolean, trustHostSet: boolean) {
  console.log('')
  if (!databaseReady) {
    console.log(fmt.yellow(`  ========================================`))
    console.log(fmt.yellow(`    Setup Not Finished`))
    console.log(fmt.yellow(`  ========================================`))
    console.log('')
    warn('The database is not ready, so the schema and the admin user are still to do:')
    for (const issue of issues) {
      console.log(`    ${fmt.yellow('-')} ${issue}`)
    }
    console.log('')
    info(`When that is done, run ${fmt.bold('pnpm run setup')} again: it goes on from your .env.`)
    console.log('')
    return
  }
  if (issues.length > 0) {
    console.log(fmt.yellow(`  ========================================`))
    console.log(fmt.yellow(`    Setup Complete (with warnings)`))
    console.log(fmt.yellow(`  ========================================`))
    console.log('')
    warn('The following steps need attention:')
    for (const issue of issues) {
      console.log(`    ${fmt.yellow('-')} ${issue}`)
    }
    console.log('')
  } else {
    console.log(fmt.success('  ========================================'))
    console.log(fmt.success('         Setup Complete!'))
    console.log(fmt.success('  ========================================'))
    console.log('')
  }
  info(`Start the dev server:  ${fmt.bold('pnpm dev')}`)
  info(`Then open:             ${fmt.bold('http://localhost:3000')}`)
  console.log('')
  info('Development:')
  console.log(`    ${fmt.dim('pnpm dev')}             Start dev server`)
  console.log(`    ${fmt.dim('pnpm db:studio')}       Visual database browser`)
  console.log(`    ${fmt.dim('pnpm test')}            Run tests`)
  console.log(`    ${fmt.dim('pnpm lint')}            Check for lint issues`)
  console.log('')
  info('Production (recommended — significantly faster):')
  console.log(`    ${fmt.dim('pnpm build')}           Build for production`)
  console.log(`    ${fmt.dim('pnpm start')}           Start production server`)
  const env = readIfExists(join(ROOT, '.env')) ?? ''
  if (trustHostSet) {
    info(
      'AUTH_TRUST_HOST=true was set in .env so that "pnpm start" can sign people in; ' +
        'behind a proxy with a fixed public URL you can set AUTH_URL instead.',
    )
  } else if (hostTrust(env) === 'untrusted') {
    warn(
      readEnv(env).AUTH_URL === ''
        ? '"pnpm start" signs nobody in with this .env: AUTH_URL is empty. Give it the public ' +
            'URL, or remove that line and set AUTH_TRUST_HOST=true.'
        : '"pnpm start" signs nobody in with this .env: add AUTH_TRUST_HOST=true, ' +
            'or AUTH_URL with the public URL (NEXTAUTH_URL alone is not enough).',
    )
  }
  console.log('')
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

main()
  .then((code) => {
    process.exitCode = code
  })
  .catch((err) => {
    console.error('')
    fail(`Setup failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
