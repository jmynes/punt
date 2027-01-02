/**
 * What the installer does next, decided from what it found. Pure.
 */

import {
  type ConnectionFailure,
  type DatabaseSettings,
  isLocalHost,
  isValidHost,
  isValidIdentifier,
  isValidPort,
  parseDatabaseUrl,
} from './database'
import { type EnvChange, isUsableDatabaseUrl, readEnv } from './env-file'

/**
 * The database settings of an existing `.env` that a full install can go on
 * with, or null: no file, a demo-mode file, or a URL the installer cannot take
 * apart (then it asks for the settings).
 */
export function reusableDatabaseSettings(envContent: string | null): DatabaseSettings | null {
  if (envContent === null) return null
  const values = readEnv(envContent)
  if (values.NEXT_PUBLIC_DEMO_MODE === 'true') return null
  if (!isUsableDatabaseUrl(values.DATABASE_URL)) return null
  const settings = parseDatabaseUrl(values.DATABASE_URL)
  if (settings === null) return null
  if (!isValidHost(settings.host) || !isValidPort(settings.port)) return null
  return settings
}

export type DatabaseStep =
  /** The role can sign in: check and create the databases through its own connection */
  | 'connection'
  /** Role or database must be made by the postgres superuser (`sudo -u postgres`): ask first */
  | 'superuser'
  /** Nothing answers at that address: the installer cannot start a server */
  | 'unreachable'
  /** Cannot be fixed from here (another machine, Windows, unusual names): show the error */
  | 'manual'

/** How the installer gets at the database, from the result of signing in as the role. */
export function decideDatabaseStep(
  access: 'ok' | ConnectionFailure,
  context: { settings: DatabaseSettings; platform: string },
): DatabaseStep {
  if (access === 'ok') return 'connection'
  if (access === 'unreachable') return 'unreachable'
  if (access === 'unknown') return 'manual'

  const { settings, platform } = context
  // `sudo -u postgres psql` reaches the server on this machine only, and the
  // names are written into SQL: plain identifiers or nothing
  const canUseSuperuser =
    platform !== 'win32' &&
    isLocalHost(settings.host) &&
    isValidIdentifier(settings.user) &&
    isValidIdentifier(settings.database)
  return canUseSuperuser ? 'superuser' : 'manual'
}

export type EnvDecision =
  /** No `.env` yet: write it */
  | 'write'
  /** The file already says what this run wants */
  | 'unchanged'
  /** Show the lines that would change and ask */
  | 'ask'
  /** Express setup: apply without asking (the changes cannot lose anything) */
  | 'update'
  /** Express setup: leave the file alone and report the difference */
  | 'keep'

/**
 * What happens to `.env`. An existing file is kept unless the user chose
 * something in this run that contradicts it, and then only the lines named in
 * `changes` are touched. Express setup never replaces a database URL that was
 * in use: it only fills in a missing AUTH_SECRET and turns a demo
 * configuration into a full one (the user has just chosen a full install).
 * It does not edit an existing file only to add AUTH_TRUST_HOST either.
 */
export function decideEnvUpdate(input: {
  express: boolean
  existing: string | null
  changes: EnvChange[]
}): EnvDecision {
  const { express, existing, changes } = input
  if (existing === null) return 'write'
  if (changes.length === 0) return 'unchanged'
  if (!express) return 'ask'
  // A working configuration is not edited unasked for the sake of one
  // optional line: the closing text says what `pnpm start` needs
  if (changes.every((change) => change.key === 'AUTH_TRUST_HOST')) return 'unchanged'

  const values = readEnv(existing)
  const wasDemo = values.NEXT_PUBLIC_DEMO_MODE === 'true'
  const replacesDatabaseUrl =
    changes.some((change) => change.key === 'DATABASE_URL') &&
    isUsableDatabaseUrl(values.DATABASE_URL) &&
    !wasDemo
  return replacesDatabaseUrl ? 'keep' : 'update'
}
