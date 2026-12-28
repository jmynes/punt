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
 */

import { execSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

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

const ROOT = new URL('..', import.meta.url).pathname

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

/** Run a shell command, printing output. Returns true on success. */
function run(cmd: string, opts?: { silent?: boolean; cwd?: string }): boolean {
  const cwd = opts?.cwd ?? ROOT
  if (!opts?.silent) {
    console.log(`  ${fmt.dim(`$ ${cmd}`)}`)
  }
  try {
    execSync(cmd, { cwd, stdio: opts?.silent ? 'pipe' : 'inherit' })
    return true
  } catch {
    return false
  }
}

/** Run a shell command and return stdout, or null on failure. */
function runCapture(cmd: string, opts?: { verbose?: boolean }): string | null {
  try {
    return execSync(cmd, { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] })
      .toString()
      .trim()
  } catch (err) {
    if (opts?.verbose && err instanceof Error && 'stderr' in err) {
      const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim()
      if (stderr) {
        console.log(`  ${fmt.dim(stderr)}`)
      }
    }
    return null
  }
}

/** Simple readline-based prompting. */
function createPrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  /** When true, askYesNo returns the default without prompting. */
  let autoAccept = false

  function ask(question: string, defaultValue?: string): Promise<string> {
    const suffix = defaultValue != null ? ` ${fmt.dim(`[${defaultValue}]`)}` : ''
    return new Promise((resolve) => {
      rl.question(`  ${fmt.cyan('?')} ${question}${suffix} `, (answer) => {
        resolve(answer.trim() || defaultValue || '')
      })
    })
  }

  function askYesNo(question: string, defaultYes = true): Promise<boolean> {
    if (autoAccept) {
      const label = defaultYes ? 'yes' : 'no'
      console.log(
        `  ${fmt.cyan('?')} ${question} ${fmt.dim(`(yes/no)`)} ${fmt.dim(`[${label}]`)} ${label}`,
      )
      return Promise.resolve(defaultYes)
    }
    const defaultLabel = defaultYes ? 'yes' : 'no'
    return new Promise((resolve) => {
      rl.question(
        `  ${fmt.cyan('?')} ${question} ${fmt.dim(`(yes/no)`)} ${fmt.dim(`[${defaultLabel}]`)} `,
        (answer) => {
          const a = answer.trim().toLowerCase()
          if (a === '') resolve(defaultYes)
          else resolve(a === 'y' || a === 'yes')
        },
      )
    })
  }

  function setAutoAccept(value: boolean) {
    autoAccept = value
  }

  /** Read a password without echoing (using raw mode). */
  function askPassword(question: string): Promise<string> {
    return new Promise((resolve) => {
      const stdin = process.stdin
      const stdout = process.stdout

      stdout.write(`  ${fmt.cyan('?')} ${question} `)

      // If stdin is not a TTY (piped input), fall back to normal readline
      if (!stdin.isTTY) {
        rl.question('', (answer) => {
          resolve(answer.trim())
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

      const onData = (data: Buffer) => {
        const ch = data.toString()
        // Enter
        if (ch === '\r' || ch === '\n') {
          cleanup()
          stdout.write('\n')
          resolve(password)
        }
        // Ctrl+C
        else if (ch === '\x03') {
          cleanup()
          stdout.write('\n')
          process.exit(1)
        }
        // Backspace
        else if (ch === '\x7f' || ch === '\b') {
          if (password.length > 0) {
            password = password.slice(0, -1)
            stdout.write('\b \b')
          }
        }
        // Regular printable character
        else if (ch.charCodeAt(0) >= 32) {
          password += ch
          stdout.write('*')
        }
      }

      stdin.on('data', onData)
    })
  }

  function close() {
    rl.close()
  }

  return { ask, askYesNo, askPassword, setAutoAccept, close }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateUsername(username: string): { valid: boolean; error?: string } {
  if (username.length < 3 || username.length > 30) {
    return { valid: false, error: 'Username must be between 3 and 30 characters' }
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    return {
      valid: false,
      error: 'Username can only contain letters, numbers, underscores, and hyphens',
    }
  }
  return { valid: true }
}

function validatePasswordStrength(password: string): { valid: boolean; errors: string[] } {
  const errors: string[] = []
  if (password.length < 12) {
    errors.push('Password must be at least 12 characters long')
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter')
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter')
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one number')
  }
  return { valid: errors.length === 0, errors }
}

function validateEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}

/** Validate a PostgreSQL identifier (database name, username) against a strict allowlist. */
function isValidIdentifier(value: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value) && value.length <= 63
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

const isWindows = process.platform === 'win32'

/** Check if a command exists on the system PATH. */
function commandExists(cmd: string): boolean {
  return runCapture(isWindows ? `where ${cmd}` : `which ${cmd}`) !== null
}

function checkPostgres(): boolean {
  return commandExists('psql')
}

interface PgInstallMethod {
  manager: string
  install: string
  initdb?: string
  start?: string
}

/** Detect the system's package manager and return PostgreSQL install commands. */
function detectPgInstallMethod(): PgInstallMethod | null {
  // Windows
  if (isWindows) {
    if (commandExists('winget')) {
      return {
        manager: 'winget',
        install: 'winget install -e --id PostgreSQL.PostgreSQL.16',
      }
    }
    if (commandExists('choco')) {
      return {
        manager: 'choco',
        install: 'choco install postgresql16 --params "/Password:postgres" -y',
      }
    }
    return null
  }

  // macOS
  if (process.platform === 'darwin') {
    if (commandExists('brew')) {
      return {
        manager: 'brew',
        install: 'brew install postgresql@16',
        start: 'brew services start postgresql@16',
      }
    }
    return null
  }

  // Linux: check /etc/os-release for distro family, fall back to package manager detection
  const osRelease = runCapture('cat /etc/os-release 2>/dev/null') ?? ''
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
      install: 'sudo apt install -y postgresql postgresql-client',
      start: 'sudo systemctl start postgresql',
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
      install: 'sudo dnf install -y postgresql-server postgresql',
      initdb: 'sudo postgresql-setup --initdb',
      start: 'sudo systemctl start postgresql',
    }
  }

  // Arch family
  if (id === 'arch' || idLike.includes('arch') || commandExists('pacman')) {
    return {
      manager: 'pacman',
      install: 'sudo pacman -S --noconfirm postgresql',
      initdb: 'sudo -u postgres initdb -D /var/lib/postgres/data',
      start: 'sudo systemctl start postgresql',
    }
  }

  return null
}

/** Attempt to install PostgreSQL using the detected package manager. */
async function installPostgres(prompt: ReturnType<typeof createPrompter>): Promise<boolean> {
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

  info(`Detected package manager: ${fmt.bold(method.manager)}`)
  console.log('')
  info('The following commands will be run:')
  console.log(`    ${fmt.dim(method.install)}`)
  if (method.initdb) {
    console.log(`    ${fmt.dim(method.initdb)}`)
  }
  if (method.start) {
    console.log(`    ${fmt.dim(method.start)}`)
  }
  console.log('')

  const proceed = await prompt.askYesNo('Install PostgreSQL now?', true)
  if (!proceed) {
    info('Skipping automatic install.')
    console.log('')
    info('Install PostgreSQL manually, then re-run: pnpm run setup')
    return false
  }

  // Run install
  info('Installing PostgreSQL...')
  if (!run(method.install)) {
    console.log('')
    fail('Installation failed. This is usually due to missing permissions or network issues.')
    info('Try running the install command manually:')
    console.log(`    ${fmt.bold(method.install)}`)
    console.log('')
    info('After installing, re-run: pnpm run setup')
    return false
  }

  // Run initdb if needed (Fedora/Arch)
  if (method.initdb) {
    info('Initializing database cluster...')
    if (!run(method.initdb)) {
      warn('initdb failed — the cluster may already be initialized. Continuing...')
    }
  }

  // Start the service (not all platforms need this — e.g., winget/choco installers start it automatically)
  if (method.start) {
    info('Starting PostgreSQL service...')
    if (!run(method.start)) {
      warn('Could not start PostgreSQL service.')
      info('Try starting it manually:')
      console.log(`    ${fmt.bold(method.start)}`)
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

/**
 * Check if pg_hba.conf uses 'ident' auth for local TCP connections and offer to
 * switch to 'scram-sha-256'. This is needed on Fedora/RHEL where the default
 * pg_hba.conf blocks password authentication over TCP.
 */
async function ensurePasswordAuth(prompt: ReturnType<typeof createPrompter>): Promise<void> {
  // Find pg_hba.conf via PostgreSQL itself
  const hbaPath = runCapture('sudo -u postgres psql -tAc "SHOW hba_file"')?.trim()
  if (!hbaPath) return // Can't determine path — skip silently

  if (!/^\/[\w./-]+$/.test(hbaPath)) {
    warn(`Unexpected pg_hba.conf path: ${hbaPath}`)
    return
  }

  let hbaContent: string
  try {
    hbaContent = runCapture(`sudo cat ${hbaPath}`) ?? ''
  } catch {
    return
  }
  if (!hbaContent) return

  // Check if any active (non-comment) lines use 'ident' for host connections
  const lines = hbaContent.split('\n')
  const hasIdent = lines.some((line) => {
    const trimmed = line.trim()
    if (trimmed.startsWith('#') || trimmed === '') return false
    // Match lines like: host all all 127.0.0.1/32 ident
    return /^host\s+/.test(trimmed) && /\bident\b/.test(trimmed)
  })

  if (!hasIdent) return // Already using password auth

  console.log('')
  warn('pg_hba.conf uses "ident" authentication for TCP connections.')
  info('This will prevent password-based connections (used by Prisma and the app).')
  console.log('')

  const fix = await prompt.askYesNo('Update pg_hba.conf to allow password authentication?', true)
  if (!fix) {
    info('Skipping. You may need to update pg_hba.conf manually if database connections fail.')
    return
  }

  // Replace 'ident' with 'scram-sha-256' on host lines
  const updated = lines
    .map((line) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('#') || trimmed === '') return line
      if (/^host\s+/.test(trimmed) && /\bident\b/.test(trimmed)) {
        return line.replace(/\bident\b/, 'scram-sha-256')
      }
      return line
    })
    .join('\n')

  // Write via sudo tee
  try {
    execSync(`sudo tee ${hbaPath} > /dev/null`, {
      input: updated,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch {
    fail('Could not update pg_hba.conf.')
    info(`You can edit it manually: sudo nano ${hbaPath}`)
    info(
      'Change "ident" to "scram-sha-256" on the host lines, then run: sudo systemctl reload postgresql',
    )
    return
  }

  // Reload PostgreSQL to apply changes
  if (run('sudo systemctl reload postgresql', { silent: true })) {
    success('Updated pg_hba.conf to use scram-sha-256 and reloaded PostgreSQL.')
  } else {
    warn('Updated pg_hba.conf but could not reload PostgreSQL.')
    info('Run manually: sudo systemctl reload postgresql')
  }
}

/** Run a shell command with environment variables and return stdout, or null on failure. */
function runCaptureEnv(
  cmd: string,
  env?: Record<string, string>,
  opts?: { verbose?: boolean },
): string | null {
  try {
    return execSync(cmd, {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : undefined,
    })
      .toString()
      .trim()
  } catch (err) {
    if (opts?.verbose && err instanceof Error && 'stderr' in err) {
      const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim()
      if (stderr) {
        console.log(`  ${fmt.dim(stderr)}`)
      }
    }
    return null
  }
}

/** Try to create a database via psql. Returns true on success. */
function createDatabase(
  dbName: string,
  dbUser: string,
  dbPassword: string,
  dbHost: string,
  dbPort: string,
): { success: boolean; alreadyExists?: boolean } {
  // Check if database already exists using a precise pg_database query
  const exists = runCapture(
    `sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${dbName}'"`,
    { verbose: true },
  )

  if (exists === null) {
    // Connection to PostgreSQL failed entirely
    warn('Could not connect to PostgreSQL to check database existence.')
  } else if (exists.trim() === '1') {
    return { success: true, alreadyExists: true }
  }

  // Try via the postgres superuser first (uses peer auth, no password needed)
  const sudoCreate = runCapture(
    `sudo -u postgres psql -c "CREATE DATABASE \\"${dbName}\\" OWNER \\"${dbUser}\\";" 2>&1`,
    { verbose: true },
  )
  if (sudoCreate !== null && !sudoCreate.includes('ERROR')) {
    return { success: true }
  }

  // Fall back to connecting as the specified user with PGPASSWORD
  const createDb = runCaptureEnv(
    `psql -h ${dbHost} -p ${dbPort} -U ${dbUser} -c "CREATE DATABASE \\"${dbName}\\";" 2>&1`,
    { PGPASSWORD: dbPassword },
    { verbose: true },
  )
  if (createDb !== null && !createDb.includes('ERROR')) {
    return { success: true }
  }

  return { success: false }
}

/** Try to create a PostgreSQL user. Password is piped via stdin to avoid exposure in process list. */
function createPgUser(
  dbUser: string,
  dbPassword: string,
): { success: boolean; alreadyExists?: boolean } {
  // Check if user exists
  const exists = runCapture(
    `sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='${dbUser}'"`,
    { verbose: true },
  )

  if (exists?.trim() === '1') {
    return { success: true, alreadyExists: true }
  }

  // Escape single quotes in password for SQL
  const escapedPassword = dbPassword.replace(/'/g, "''")
  const sql = `CREATE USER "${dbUser}" WITH PASSWORD '${escapedPassword}' CREATEDB;`

  try {
    execSync('sudo -u postgres psql', {
      cwd: ROOT,
      input: sql,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    return { success: true }
  } catch {
    return { success: false }
  }
}

function generateAuthSecret(): string {
  // Try openssl first
  const secret = runCapture('openssl rand -base64 32')
  if (secret) return secret

  // Fallback to Node.js crypto
  return randomBytes(32).toString('base64')
}

function buildEnvFile(vars: Record<string, string>): string {
  const examplePath = `${ROOT}.env.example`
  let template: string

  if (existsSync(examplePath)) {
    template = readFileSync(examplePath, 'utf-8')
  } else {
    // Minimal fallback template
    template = [
      '# PUNT Environment Configuration',
      '# Generated by pnpm setup',
      '',
      'DATABASE_URL="postgresql://punt:punt@localhost:5432/punt"',
      'AUTH_SECRET="your-secret-key-here"',
      '# NEXT_PUBLIC_DEMO_MODE=true',
      'NEXT_PUBLIC_DEBUG=false',
      'TRUST_PROXY=false',
      '',
    ].join('\n')
  }

  let result = template

  // Replace placeholder values with actual values
  for (const [key, value] of Object.entries(vars)) {
    // Match both quoted and unquoted values, and commented-out lines
    const patterns = [
      // DATABASE_URL="..." or AUTH_SECRET="..."
      new RegExp(`^${key}="[^"]*"`, 'm'),
      // DATABASE_URL=... (unquoted)
      new RegExp(`^${key}=[^\\n]*`, 'm'),
      // # DATABASE_URL="..." (commented out)
      new RegExp(`^#\\s*${key}="[^"]*"`, 'm'),
      // # DATABASE_URL=... (commented out, unquoted)
      new RegExp(`^#\\s*${key}=[^\\n]*`, 'm'),
    ]

    let replaced = false
    for (const pattern of patterns) {
      if (pattern.test(result)) {
        result = result.replace(pattern, `${key}="${value}"`)
        replaced = true
        break
      }
    }

    // If key wasn't found in template, append it
    if (!replaced) {
      result = `${result.trimEnd()}\n${key}="${value}"\n`
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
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
    return
  }

  // ----------------------------------------------------------
  // Express vs custom setup
  // ----------------------------------------------------------
  console.log('')
  info('Express setup uses standard defaults (recommended for most users).')
  info("You'll provide database and admin credentials — everything else is automatic.")
  const express = await prompt.askYesNo('Use express setup?', true)
  if (express) {
    prompt.setAutoAccept(true)
  }

  // ----------------------------------------------------------
  // Step 1: Detect PostgreSQL
  // ----------------------------------------------------------
  stepHeader(1, TOTAL_STEPS, 'PostgreSQL Detection')

  if (checkPostgres()) {
    const version = runCapture('psql --version')
    success(`PostgreSQL found: ${version}`)
  } else {
    warn('PostgreSQL (psql) not found on your PATH.')
    console.log('')
    const installed = await installPostgres(prompt)
    if (!installed) {
      prompt.close()
      process.exit(1)
    }
  }

  // Check if pg_hba.conf needs to be updated for password auth (common on Fedora/RHEL)
  await ensurePasswordAuth(prompt)

  // ----------------------------------------------------------
  // Step 2: Database setup
  // ----------------------------------------------------------
  stepHeader(2, TOTAL_STEPS, 'Database Setup')

  const dbUser = await prompt.ask('PostgreSQL username:', 'punt')
  if (!isValidIdentifier(dbUser)) {
    fail(
      `Invalid username "${dbUser}". Must start with a letter or underscore, contain only alphanumerics/underscores, and be at most 63 characters.`,
    )
    prompt.close()
    process.exit(1)
  }

  const dbPassword = await prompt.askPassword('PostgreSQL password (default: punt):')
  const effectiveDbPassword = dbPassword || 'punt'
  const dbHost = await prompt.ask('PostgreSQL host:', 'localhost')
  if (!/^[a-zA-Z0-9._-]+$/.test(dbHost)) {
    fail(
      `Invalid host "${dbHost}". Must contain only alphanumeric characters, dots, hyphens, and underscores.`,
    )
    prompt.close()
    process.exit(1)
  }
  const dbPort = await prompt.ask('PostgreSQL port:', '5432')
  if (!/^\d{1,5}$/.test(dbPort) || Number(dbPort) < 1 || Number(dbPort) > 65535) {
    fail(`Invalid port "${dbPort}". Must be a number between 1 and 65535.`)
    prompt.close()
    process.exit(1)
  }
  const dbName = await prompt.ask('Database name:', 'punt')

  if (!isValidIdentifier(dbName)) {
    fail(
      `Invalid database name "${dbName}". Must start with a letter or underscore, contain only alphanumerics/underscores, and be at most 63 characters.`,
    )
    prompt.close()
    process.exit(1)
  }

  const databaseUrl = `postgresql://${dbUser}:${effectiveDbPassword}@${dbHost}:${dbPort}/${dbName}`

  info('Attempting to create PostgreSQL user...')
  const userResult = createPgUser(dbUser, effectiveDbPassword)
  if (userResult.alreadyExists) {
    success(`User "${dbUser}" already exists.`)
  } else if (userResult.success) {
    success(`User "${dbUser}" created.`)
  } else {
    warn(`Could not auto-create user "${dbUser}".`)
    info('You may need to create it manually:')
    console.log(
      fmt.dim(
        `    sudo -u postgres psql -c "CREATE USER \\"${dbUser}\\" WITH PASSWORD '...' CREATEDB;"`,
      ),
    )
  }

  info(`Creating database "${dbName}"...`)
  const dbResult = createDatabase(dbName, dbUser, effectiveDbPassword, dbHost, dbPort)
  if (dbResult.alreadyExists) {
    success(`Database "${dbName}" already exists.`)
  } else if (dbResult.success) {
    success(`Database "${dbName}" created.`)
  } else {
    warn(`Could not auto-create database "${dbName}".`)
    info('You may need to create it manually:')
    console.log(
      fmt.dim(
        `    sudo -u postgres psql -c "CREATE DATABASE \\"${dbName}\\" OWNER \\"${dbUser}\\";"`,
      ),
    )
  }

  // Optionally create test database
  const wantTestDb = await prompt.askYesNo('Create a test database (for running tests)?', true)
  let testDatabaseUrl: string | undefined

  if (wantTestDb) {
    const testDbName = `${dbName}_test`
    const testResult = createDatabase(testDbName, dbUser, effectiveDbPassword, dbHost, dbPort)
    testDatabaseUrl = `postgresql://${dbUser}:${effectiveDbPassword}@${dbHost}:${dbPort}/${testDbName}`

    if (testResult.alreadyExists) {
      success(`Test database "${testDbName}" already exists.`)
    } else if (testResult.success) {
      success(`Test database "${testDbName}" created.`)
    } else {
      warn(`Could not auto-create test database "${testDbName}".`)
    }
  }

  // ----------------------------------------------------------
  // Step 3: Generate .env
  // ----------------------------------------------------------
  stepHeader(3, TOTAL_STEPS, 'Environment Configuration')

  const envPath = `${ROOT}.env`
  const envExists = existsSync(envPath)

  if (envExists) {
    warn('.env file already exists.')
    const overwrite = await prompt.askYesNo('Overwrite existing .env file?', true)
    if (!overwrite) {
      info('Keeping existing .env file.')
    } else {
      writeEnvFile(envPath, databaseUrl)
    }
  } else {
    writeEnvFile(envPath, databaseUrl)
  }

  // Update .env.test DATABASE_URL if test DB was created
  if (testDatabaseUrl) {
    const envTestPath = `${ROOT}.env.test`

    if (existsSync(envTestPath)) {
      // Update DATABASE_URL in existing .env.test, preserve everything else
      const existing = readFileSync(envTestPath, 'utf-8')
      const updated = existing.replace(
        /^DATABASE_URL="[^"]*"/m,
        `DATABASE_URL="${testDatabaseUrl}"`,
      )
      if (updated !== existing) {
        writeFileSync(envTestPath, updated, { encoding: 'utf-8', mode: 0o600 })
        success('Updated DATABASE_URL in .env.test.')
      } else {
        info('.env.test already has the correct DATABASE_URL.')
      }
    } else {
      const envTestContent = [
        '# Test environment configuration',
        '# Generated by pnpm setup',
        '',
        '# CRITICAL: Use a separate test database to prevent wiping production data',
        `DATABASE_URL="${testDatabaseUrl}"`,
        '',
        '# Auth secret for tests (can be any value for testing)',
        'AUTH_SECRET="test-secret-do-not-use-in-production"',
        'AUTH_TRUST_HOST=true',
        '',
        '# Disable debug logging in tests',
        'NEXT_PUBLIC_DEBUG=false',
        '',
      ].join('\n')

      writeFileSync(envTestPath, envTestContent, { encoding: 'utf-8', mode: 0o600 })
      success('Wrote .env.test with test database URL.')
    }
  }

  // ----------------------------------------------------------
  // Step 4: Install dependencies
  // ----------------------------------------------------------
  stepHeader(4, TOTAL_STEPS, 'Install Dependencies')

  const nodeModulesExist = existsSync(`${ROOT}node_modules`)
  if (nodeModulesExist) {
    info('node_modules already exists.')
    const reinstall = await prompt.askYesNo('Re-install dependencies?', false)
    if (reinstall) {
      run('pnpm install', { cwd: ROOT })
      success('Dependencies installed.')
    } else {
      info('Skipping dependency installation.')
    }
  } else {
    info('Installing dependencies...')
    const ok = run('pnpm install', { cwd: ROOT })
    if (ok) {
      success('Dependencies installed.')
    } else {
      fail('Failed to install dependencies. Please run "pnpm install" manually.')
    }
  }

  // ----------------------------------------------------------
  // Step 5: Prisma setup
  // ----------------------------------------------------------
  stepHeader(5, TOTAL_STEPS, 'Database Schema Setup')

  info('Generating Prisma client...')
  const genOk = run('pnpm db:generate', { cwd: ROOT })
  if (genOk) {
    success('Prisma client generated.')
  } else {
    fail('Failed to generate Prisma client.')
    info('You can retry manually: pnpm db:generate')
    issues.push('Prisma client generation failed — run "pnpm db:generate" manually')
  }

  info('Pushing schema to database...')
  const pushOk = run('pnpm db:push', { cwd: ROOT })
  if (pushOk) {
    success('Database schema pushed.')
  } else {
    fail('Failed to push schema to database.')
    info('Check your DATABASE_URL in .env and ensure PostgreSQL is running.')
    info('You can retry manually: pnpm db:push')
    issues.push('Database schema push failed — run "pnpm db:push" manually')
  }

  // ----------------------------------------------------------
  // Step 6: Create admin user
  // ----------------------------------------------------------
  stepHeader(6, TOTAL_STEPS, 'Create Admin User')

  const wantAdmin = await prompt.askYesNo('Create an admin user now?', true)

  if (wantAdmin) {
    await createAdminUser(prompt)
  } else {
    info('Skipping admin user creation.')
    info('You can create one later: pnpm db:seed --username <user> --password <pass> --name <name>')
  }

  // ----------------------------------------------------------
  // Done
  // ----------------------------------------------------------
  printCompletionBanner(issues)
  prompt.close()
}

async function setupDemoMode(prompt: ReturnType<typeof createPrompter>) {
  stepHeader(1, 3, 'Demo Mode Configuration')

  const envPath = `${ROOT}.env`
  const authSecret = generateAuthSecret()

  const envContent = [
    '# PUNT Environment Configuration',
    '# Generated by pnpm setup (demo mode)',
    '',
    '# Demo mode - all data stored in browser localStorage',
    'NEXT_PUBLIC_DEMO_MODE=true',
    '',
    '# Placeholder DATABASE_URL (not used in demo mode; kept so tools that expect it do not complain)',
    'DATABASE_URL="postgresql://unused:unused@localhost:5432/unused"',
    '',
    `AUTH_SECRET="${authSecret}"`,
    'AUTH_TRUST_HOST=true',
    '',
    'NEXT_PUBLIC_DEBUG=false',
    '',
  ].join('\n')

  const envExists = existsSync(envPath)
  if (envExists) {
    warn('.env file already exists.')
    const overwrite = await prompt.askYesNo('Overwrite existing .env file?', true)
    if (!overwrite) {
      info('Keeping existing .env file.')
    } else {
      writeFileSync(envPath, envContent, { encoding: 'utf-8', mode: 0o600 })
      success('Wrote .env for demo mode.')
    }
  } else {
    writeFileSync(envPath, envContent, { encoding: 'utf-8', mode: 0o600 })
    success('Wrote .env for demo mode.')
  }

  stepHeader(2, 3, 'Install Dependencies')

  const nodeModulesExist = existsSync(`${ROOT}node_modules`)
  if (nodeModulesExist) {
    info('node_modules already exists.')
    const reinstall = await prompt.askYesNo('Re-install dependencies?', false)
    if (reinstall) {
      run('pnpm install', { cwd: ROOT })
    } else {
      info('Skipping dependency installation.')
    }
  } else {
    info('Installing dependencies...')
    run('pnpm install', { cwd: ROOT })
  }
  success('Dependencies ready.')

  stepHeader(3, 3, 'Generate Prisma Client')
  info('Generating Prisma client (needed even in demo mode for type definitions)...')
  const genOk = run('pnpm db:generate', { cwd: ROOT })
  if (genOk) {
    success('Prisma client generated.')
  } else {
    fail('Failed to generate Prisma client.')
    info('You can retry manually: pnpm db:generate')
  }

  console.log('')
  console.log(fmt.success('  ========================================'))
  console.log(fmt.success('       Demo Mode Setup Complete!'))
  console.log(fmt.success('  ========================================'))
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
  info("Demo mode stores all data in your browser's localStorage.")
  info('No database connection is needed.')
  console.log('')
}

async function createAdminUser(prompt: ReturnType<typeof createPrompter>) {
  // Collect username
  let username = ''
  while (true) {
    username = await prompt.ask('Admin username (3-30 chars, alphanumeric/-/_):')
    if (!username) {
      warn('Username is required.')
      continue
    }
    const validation = validateUsername(username)
    if (!validation.valid) {
      warn(validation.error ?? 'Invalid username.')
      continue
    }
    break
  }

  // Collect display name
  let displayName = ''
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

  // Hash password and create user via Prisma
  info('Creating admin user...')

  try {
    const bcrypt = await import('bcryptjs')
    // Prisma 7 does not read .env itself; load the file this setup just wrote.
    // No override: a DATABASE_URL already in the shell wins, exactly as it does
    // for the `pnpm db:push` step above, so both steps hit the same database.
    const { config: loadEnv } = await import('dotenv')
    loadEnv({ path: `${ROOT}.env`, quiet: true })
    const { createPrismaClient } = await import('../src/lib/prisma-client')
    const { equalsIgnoreCase } = await import('../src/lib/case-insensitive')
    const prisma = createPrismaClient()

    try {
      // Check if username already exists
      const existingUser = await prisma.user.findFirst({
        where: { username: { equals: username, mode: 'insensitive' } },
      })

      if (existingUser) {
        warn(`Username "${username}" already exists.`)
        info('You can log in with this username at http://localhost:3000/login')
        await prisma.$disconnect()
        return
      }

      // Check if email already exists (addresses are unique regardless of case)
      if (email) {
        const existingEmail = await prisma.user.findFirst({
          where: { email: equalsIgnoreCase(email) },
        })
        if (existingEmail) {
          warn(`Email "${email}" is already in use. Creating user without email.`)
          email = null
        }
      }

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
    } finally {
      await prisma.$disconnect()
    }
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
        `    pnpm db:seed --username ${username} --password <password> --name "${displayName}"`,
      ),
    )
  }
}

function writeEnvFile(envPath: string, databaseUrl: string) {
  const authSecret = generateAuthSecret()
  const envContent = buildEnvFile({
    DATABASE_URL: databaseUrl,
    AUTH_SECRET: authSecret,
  })

  writeFileSync(envPath, envContent, { encoding: 'utf-8', mode: 0o600 })
  success('Wrote .env file.')
  info(`AUTH_SECRET generated: ${fmt.dim(`${authSecret.substring(0, 8)}...`)}`)
}

function printCompletionBanner(issues: string[] = []) {
  console.log('')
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
  console.log('')
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

main().catch((err) => {
  console.error('')
  fail(`Setup failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
