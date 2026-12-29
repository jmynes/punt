/**
 * Global test setup - runs once before all tests
 *
 * This ensures tests use an isolated test database, not the production database.
 * The schema is synced to the test database before tests run (never destructively),
 * and the accounts, projects and rate limit counters of an earlier run are removed.
 */

import { execSync } from 'node:child_process'

export async function setup() {
  console.log('\n🧪 Setting up test database...')

  // Verify we're using the test database URL
  const dbUrl = process.env.DATABASE_URL
  if (!dbUrl?.includes('punt_test')) {
    throw new Error(
      `❌ Tests must use test database!\n` +
        `   Current DATABASE_URL: ${dbUrl}\n` +
        `   Expected: a PostgreSQL URL containing "punt_test"\n\n` +
        `   This safety check prevents accidentally wiping your production database.\n` +
        `   Ensure .env.test is loaded with DATABASE_URL pointing to the punt_test database`,
    )
  }

  // Sync the schema to the test database. This is a plain `db push`, without
  // --accept-data-loss: it never drops data, and Prisma 7 refuses to run the
  // destructive form for AI agents without explicit user consent.
  try {
    execSync('pnpm exec prisma db push', {
      stdio: 'pipe',
      env: { ...process.env },
    })
    console.log('   Applied schema to test database')
    // The indexes Prisma cannot express (unique lower(username), ...), which
    // `pnpm db:push` gives every real database. Idempotent, and never fails
    // on existing rows: it reports them and skips the index.
    // Its warnings (stderr) are shown: a skipped index makes the tests that
    // rely on it fail.
    execSync('pnpm exec tsx prisma/create-indexes.ts', {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env },
    })
    // What a run that was killed in the middle of a file left behind (its
    // users, system administrators included) must not be there for this one
    execSync('pnpm exec tsx src/__tests__/clean-test-database.ts', {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...process.env },
    })
  } catch (error) {
    const output = error instanceof Error && 'stderr' in error ? String(error.stderr) : ''
    console.error('❌ Failed to set up test database.')
    if (output) console.error(output)
    console.error(
      '   If Prisma reports that the change would lose data, the test database has\n' +
        '   rows that block the new schema. Reset it yourself, then re-run the tests:\n' +
        '     dropdb <test database> && createdb <test database>\n' +
        '   (use the database named in DATABASE_URL in .env.test)',
    )
    throw new Error('Test database setup failed: prisma db push did not succeed')
  }

  console.log('✅ Test database ready\n')
}

export async function teardown() {
  console.log('\n🧹 Test run complete.\n')
}
