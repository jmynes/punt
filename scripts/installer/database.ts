/**
 * The installer's decisions about the database: the connection URL, the SQL it
 * asks a superuser to run, what a failed connection means and which lines of
 * pg_hba.conf would change. Pure: nothing here runs a command.
 */

export interface DatabaseSettings {
  user: string
  password: string
  host: string
  port: string
  database: string
}

/** Percent-encode one part of a URL, including the characters `encodeURIComponent` leaves. */
function encodeUrlPart(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

/**
 * The connection URL for `.env`. User and password are percent-encoded: a
 * password such as `p@ss/w#rd` would otherwise move the host, the path or the
 * fragment of the URL.
 */
export function buildDatabaseUrl(settings: DatabaseSettings): string {
  const { user, password, host, port, database } = settings
  return `postgresql://${encodeUrlPart(user)}:${encodeUrlPart(password)}@${host}:${port}/${encodeUrlPart(database)}`
}

/** The parts of a PostgreSQL URL, or null when it is not one the installer can work with. */
export function parseDatabaseUrl(url: string): DatabaseSettings | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return null
  try {
    const user = decodeURIComponent(parsed.username)
    const password = decodeURIComponent(parsed.password)
    const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
    if (!user || !parsed.hostname || !database) return null
    return { user, password, host: parsed.hostname, port: parsed.port || '5432', database }
  } catch {
    // A "%" that does not start an escape
    return null
  }
}

/** A PostgreSQL identifier (database or role name) from a strict allowlist. */
export function isValidIdentifier(value: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value) && value.length <= 63
}

export function isValidHost(value: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(value)
}

export function isValidPort(value: string): boolean {
  return /^\d{1,5}$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
}

/** True when the host is this machine, where `sudo -u postgres` reaches the same server. */
export function isLocalHost(host: string): boolean {
  return ['localhost', '127.0.0.1', '::1'].includes(host.toLowerCase())
}

/**
 * Name of the test database that goes with a database. The test setup refuses
 * any database whose name does not contain "punt_test".
 */
export function testDatabaseName(database: string): string {
  const name = `${database}_test`
  return name.includes('punt_test') ? name : `${database}_punt_test`
}

/** `CREATE USER` for the installer's role, with the password as an escaped string constant. */
export function createRoleSql(user: string, password: string): string {
  if (!isValidIdentifier(user)) throw new Error(`Not a plain PostgreSQL identifier: ${user}`)
  // E'' syntax: backslashes are escapes whatever standard_conforming_strings is
  const literal = password.replace(/\\/g, '\\\\').replace(/'/g, "''")
  return `CREATE USER "${user}" WITH PASSWORD E'${literal}' CREATEDB;`
}

export function createDatabaseSql(database: string, owner?: string): string {
  if (!isValidIdentifier(database)) {
    throw new Error(`Not a plain PostgreSQL identifier: ${database}`)
  }
  if (owner === undefined) return `CREATE DATABASE "${database}";`
  if (!isValidIdentifier(owner)) throw new Error(`Not a plain PostgreSQL identifier: ${owner}`)
  return `CREATE DATABASE "${database}" OWNER "${owner}";`
}

export type ConnectionFailure =
  /** pg_hba.conf asks for ident on TCP connections: no password is ever accepted */
  | 'ident'
  /** The server refused the role or its password (it does not say which) */
  | 'rejected'
  /** pg_hba.conf has no line for this connection */
  | 'no-hba-entry'
  /** No server answered at that host and port */
  | 'unreachable'
  | 'unknown'

/** What the error of a failed `psql` connection means for the installer. */
export function classifyConnectionError(stderr: string): ConnectionFailure {
  if (/ident authentication failed/i.test(stderr)) return 'ident'
  if (/no pg_hba\.conf entry/i.test(stderr)) return 'no-hba-entry'
  if (/password authentication failed|role "[^"]*" does not exist/i.test(stderr)) return 'rejected'
  if (
    /connection refused|could not connect|could not translate host name|timeout expired|no route to host|network is unreachable/i.test(
      stderr,
    )
  ) {
    return 'unreachable'
  }
  return 'unknown'
}

export interface PgHbaChange {
  /** 1-based line number */
  line: number
  before: string
  after: string
}

export interface PgHbaPlan {
  changes: PgHbaChange[]
  /** The whole file with the changes applied */
  updated: string
}

const HBA_TCP_TYPES = new Set(['host', 'hostssl', 'hostnossl', 'hostgssenc', 'hostnogssenc'])

/**
 * Which lines of pg_hba.conf stop password sign-in over TCP, and what they
 * become: on an active `host` line whose METHOD is `ident`, the method turns
 * into `scram-sha-256` and the ident options after it (`map=`) are dropped.
 * Every other line, comment and column is left exactly as it is.
 */
export function planPgHbaUpdate(content: string): PgHbaPlan {
  const changes: PgHbaChange[] = []
  const lines = content.split('\n')

  const updated = lines.map((line, index) => {
    const tokens = [...line.matchAll(/\S+/g)]
    if (tokens.length < 5 || tokens[0][0].startsWith('#')) return line
    if (!HBA_TCP_TYPES.has(tokens[0][0])) return line

    // TYPE DATABASE USER ADDRESS [NETMASK] METHOD [OPTIONS]: the address is
    // either CIDR (one column) or an IP address followed by a netmask
    const hasNetmask = /^[\d.]+$|:/.test(tokens[4][0]) && !tokens[4][0].includes('/')
    const method = tokens[hasNetmask ? 5 : 4]
    if (method === undefined || method[0] !== 'ident') return line

    const after = `${line.slice(0, method.index)}scram-sha-256`
    changes.push({ line: index + 1, before: line, after })
    return after
  })

  return { changes, updated: updated.join('\n') }
}
