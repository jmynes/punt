import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import {
  buildDatabaseUrl,
  classifyConnectionError,
  createRoleSql,
  isLocalHost,
  isValidIdentifier,
  parseDatabaseUrl,
  planPgHbaUpdate,
  testDatabaseName,
} from '../database'

// node-postgres' own parser, reached the way the app reaches it (through the
// Prisma driver adapter): it is not a direct dependency
const requireFromAdapter = createRequire(
  createRequire(import.meta.url).resolve('@prisma/adapter-pg'),
)
const { parse: parsePgConnectionString } = createRequire(requireFromAdapter.resolve('pg'))(
  'pg-connection-string',
) as { parse: (url: string) => Record<string, string | null | undefined> }

const base = { user: 'punt', host: 'localhost', port: '5432', database: 'punt' }

describe('buildDatabaseUrl', () => {
  it('leaves a simple password as it is', () => {
    expect(buildDatabaseUrl({ ...base, password: 'punt' })).toBe(
      'postgresql://punt:punt@localhost:5432/punt',
    )
  })

  it.each([
    'p@ss/w#rd% x',
    'a:b?c&d=e',
    `quote"and'apostrophe`,
    'back\\slash$dollar',
    '!*()[]{}<>|^~`+,;',
    'ünïcödé-密码',
    '%41 is not A',
  ])('encodes %j so that every parser reads the same password back', (password) => {
    const url = buildDatabaseUrl({ ...base, password })

    // What the installer's own check of an existing .env reads
    expect(parseDatabaseUrl(url)).toEqual({ ...base, password })
    // WHATWG URL
    const parsed = new URL(url)
    expect(decodeURIComponent(parsed.password)).toBe(password)
    expect(parsed.hostname).toBe('localhost')
    expect(parsed.port).toBe('5432')
    expect(parsed.pathname).toBe('/punt')
    // node-postgres, which the app connects through
    const pg = parsePgConnectionString(url)
    expect(pg.password).toBe(password)
    expect(pg.user).toBe('punt')
    expect(pg.host).toBe('localhost')
    expect(pg.database).toBe('punt')
    // Nothing that would end a double-quoted .env value or start a comment
    expect(url).not.toMatch(/["'#\s\\$]/)
  })
})

describe('parseDatabaseUrl', () => {
  it('reads the parts of a URL, with the default port', () => {
    expect(parseDatabaseUrl('postgres://u:p%40q@db.example.com/app?sslmode=verify-full')).toEqual({
      user: 'u',
      password: 'p@q',
      host: 'db.example.com',
      port: '5432',
      database: 'app',
    })
  })

  it.each([
    '',
    'not a url',
    'mysql://u:p@localhost/db',
    'postgresql://localhost/db',
    'postgresql://u:p@localhost',
    'postgresql://u:p%ZZ@localhost/db',
  ])('answers null for %j', (url) => {
    expect(parseDatabaseUrl(url)).toBeNull()
  })
})

describe('identifiers and hosts', () => {
  it('accepts plain PostgreSQL identifiers only', () => {
    expect(isValidIdentifier('punt_test_1')).toBe(true)
    expect(isValidIdentifier('_x')).toBe(true)
    expect(isValidIdentifier('1abc')).toBe(false)
    expect(isValidIdentifier('a-b')).toBe(false)
    expect(isValidIdentifier('a"; DROP')).toBe(false)
    expect(isValidIdentifier('a'.repeat(64))).toBe(false)
  })

  it('knows which hosts are this machine', () => {
    expect(isLocalHost('localhost')).toBe(true)
    expect(isLocalHost('127.0.0.1')).toBe(true)
    expect(isLocalHost('LOCALHOST')).toBe(true)
    expect(isLocalHost('db.example.com')).toBe(false)
    expect(isLocalHost('10.0.0.5')).toBe(false)
  })

  it('names the test database so that the test suite accepts it', () => {
    expect(testDatabaseName('punt')).toBe('punt_test')
    expect(testDatabaseName('punt_test_442_fresh')).toBe('punt_test_442_fresh_test')
    // The test setup refuses a database whose name does not contain "punt_test"
    expect(testDatabaseName('tracker')).toBe('tracker_punt_test')
  })
})

describe('createRoleSql', () => {
  it('quotes the password as a string constant', () => {
    expect(createRoleSql('punt', 'plain')).toBe(
      `CREATE USER "punt" WITH PASSWORD E'plain' CREATEDB;`,
    )
  })

  it('escapes apostrophes and backslashes', () => {
    expect(createRoleSql('punt', `it's a \\ test`)).toBe(
      `CREATE USER "punt" WITH PASSWORD E'it''s a \\\\ test' CREATEDB;`,
    )
  })

  it('refuses a role name that is not a plain identifier', () => {
    expect(() => createRoleSql('a"b', 'x')).toThrow()
  })
})

describe('classifyConnectionError', () => {
  it.each([
    [
      'psql: error: connection to server at "localhost" (127.0.0.1), port 5432 failed: FATAL:  Ident authentication failed for user "punt"',
      'ident',
    ],
    [
      'psql: error: connection to server at "localhost" (::1), port 5432 failed: FATAL:  password authentication failed for user "punt"',
      'rejected',
    ],
    ['psql: error: FATAL:  role "punt" does not exist', 'rejected'],
    [
      'psql: error: FATAL:  no pg_hba.conf entry for host "127.0.0.1", user "punt", database "postgres", no encryption',
      'no-hba-entry',
    ],
    [
      'psql: error: connection to server at "localhost" (127.0.0.1), port 5999 failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?',
      'unreachable',
    ],
    [
      'psql: error: could not translate host name "nope.invalid" to address: Name or service not known',
      'unreachable',
    ],
    ['psql: error: something nobody has seen before', 'unknown'],
  ])('%j is %s', (stderr, expected) => {
    expect(classifyConnectionError(stderr)).toBe(expected)
  })

  it('prefers the ident failure when the client tried two addresses', () => {
    const stderr = [
      'connection to server at "localhost" (::1), port 5432 failed: Connection refused',
      'connection to server at "localhost" (127.0.0.1), port 5432 failed: FATAL:  Ident authentication failed for user "punt"',
    ].join('\n')
    expect(classifyConnectionError(stderr)).toBe('ident')
  })
})

describe('planPgHbaUpdate', () => {
  const hba = [
    '# TYPE  DATABASE        USER            ADDRESS                 METHOD',
    'local   all             all                                     peer',
    '# host all all 0.0.0.0/0 ident',
    'host    all             all             127.0.0.1/32            ident',
    'host    all             all             ::1/128                 ident map=mymap',
    'host    replication     all             127.0.0.1/32            scram-sha-256',
    'hostssl ident           ident           10.0.0.0/8              md5',
    '',
  ].join('\n')

  it('changes only the method of active host lines that use ident', () => {
    const plan = planPgHbaUpdate(hba)
    expect(plan.changes).toEqual([
      {
        line: 4,
        before: 'host    all             all             127.0.0.1/32            ident',
        after: 'host    all             all             127.0.0.1/32            scram-sha-256',
      },
      {
        line: 5,
        before: 'host    all             all             ::1/128                 ident map=mymap',
        after: 'host    all             all             ::1/128                 scram-sha-256',
      },
    ])
    const lines = plan.updated.split('\n')
    const original = hba.split('\n')
    expect(lines).toHaveLength(original.length)
    for (const [index, line] of lines.entries()) {
      if (index !== 3 && index !== 4) expect(line).toBe(original[index])
    }
  })

  it('leaves a database or user that happens to be called ident alone', () => {
    const plan = planPgHbaUpdate('host ident ident 127.0.0.1/32 ident\n')
    expect(plan.updated).toBe('host ident ident 127.0.0.1/32 scram-sha-256\n')
  })

  it('reports nothing to change when no host line uses ident', () => {
    const content = 'local all all peer\nhost all all 127.0.0.1/32 scram-sha-256\n'
    expect(planPgHbaUpdate(content)).toEqual({ changes: [], updated: content })
  })
})
