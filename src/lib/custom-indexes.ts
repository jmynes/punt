/**
 * PostgreSQL indexes the Prisma schema cannot express. `pnpm db:push` creates
 * them after `prisma db push` (see `prisma/create-indexes.ts`), and so does the
 * test setup. A plain `prisma db push` leaves them alone: Prisma does not
 * manage expression or partial indexes.
 *
 * The two indexes on "User" are what makes usernames and email addresses
 * unique regardless of case. The routes check for an existing "bob" before
 * they create "Bob", but two concurrent requests both pass that check; only
 * the database can refuse the second insert (Prisma `P2002`, which the routes
 * answer as "already exists").
 */

interface RawClient {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): PromiseLike<T>
  $executeRawUnsafe(query: string, ...values: unknown[]): PromiseLike<number>
}

interface IndexLog {
  info: (message: string) => void
  warn: (message: string) => void
}

export interface CustomIndexReport {
  /** Indexes that exist after the run (created now or already there) */
  created: string[]
  /** Indexes that could not be created because existing rows collide */
  skipped: Array<{
    index: string
    /** Each group of stored values that are the same once lowercased */
    duplicates: string[][]
  }>
}

/** Unique-regardless-of-case indexes on "User". */
const CASE_INSENSITIVE_UNIQUE = [
  { index: 'User_username_lower_idx', column: 'username', what: 'usernames' },
  { index: 'User_email_lower_idx', column: 'email', what: 'email addresses' },
] as const

/** PostgreSQL `unique_violation`: rows that collide appeared while the index was being built. */
function isUniqueViolation(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  return /23505|could not create unique index/i.test(text)
}

/** Groups of values in a "User" column that differ only in case. */
async function findCaseDuplicates(client: RawClient, column: string): Promise<string[][]> {
  const rows = await client.$queryRawUnsafe<Array<{ spellings: string[] }>>(
    `SELECT array_agg("${column}" ORDER BY "${column}") AS spellings
       FROM "User"
      WHERE "${column}" IS NOT NULL
      GROUP BY lower("${column}")
     HAVING count(*) > 1
      ORDER BY lower("${column}")`,
  )
  return rows.map((row) => row.spellings)
}

/**
 * Create the custom indexes that do not exist yet. Idempotent.
 *
 * A unique index cannot be built over rows that already collide. Such an
 * index is skipped and the colliding values are reported, so that upgrading
 * an existing install never fails on its own data: the rest of `pnpm db:push`
 * still runs, and the index is created by the next run after the duplicates
 * have been renamed or removed.
 *
 * @param client - A Prisma client or transaction client
 * @param log - Where progress and warnings go (the console by default)
 */
export async function ensureCustomIndexes(
  client: RawClient,
  log: IndexLog = console,
): Promise<CustomIndexReport> {
  const report: CustomIndexReport = { created: [], skipped: [] }

  for (const { index, column, what } of CASE_INSENSITIVE_UNIQUE) {
    let duplicates = await findCaseDuplicates(client, column)
    if (duplicates.length === 0) {
      try {
        await client.$executeRawUnsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "${index}" ON "User" (lower("${column}"))`,
        )
        report.created.push(index)
        log.info(`Created index: ${index}`)
        continue
      } catch (error) {
        // A colliding row was inserted between the check and the build
        if (!isUniqueViolation(error)) throw error
        duplicates = await findCaseDuplicates(client, column)
      }
    }

    report.skipped.push({ index, duplicates })
    log.warn(
      [
        `Skipped index ${index}: ${duplicates.length} group(s) of ${what} differ only in case:`,
        ...duplicates.map((group) => `  - ${group.join(', ')}`),
        `Until the index exists, ${what} that differ only in case can still be created.`,
        'Rename or remove all but one account in each group, then run: pnpm db:indexes',
      ].join('\n'),
    )
  }

  // Sprint numbers are unique per project. Declared here as a partial index
  // (numbered sprints only) rather than @@unique in the schema: Prisma treats
  // adding a unique constraint to an existing table as potential data loss and
  // would require --accept-data-loss on every upgrade.
  await client.$executeRawUnsafe(
    `CREATE UNIQUE INDEX IF NOT EXISTS "Sprint_projectId_number_key" ON "Sprint" ("projectId", "number") WHERE "number" IS NOT NULL`,
  )
  report.created.push('Sprint_projectId_number_key')
  log.info('Created index: Sprint_projectId_number_key')

  return report
}
