/**
 * Removing what an earlier test run left in the test database.
 *
 * Every database test file creates its own users and projects and removes
 * them when it is done. A run that is killed in the middle of a file never
 * gets that far: its users stay, system administrators included. The next run
 * then starts with strangers in the database, and anything that depends on
 * who else exists (above all "the only active system administrator") fails
 * for no reason of its own.
 *
 * The global setup calls this before the first test, so every run starts
 * without accounts, records of deleted accounts, projects or rate limit
 * counters. It must only ever be
 * pointed at a test database: the global setup has checked the URL by then,
 * and this checks it again.
 */

/** The parts of a Prisma client this needs (the app's client and a script's both fit). */
export interface LeftoverCleanupClient {
  rateLimit: { deleteMany(): PromiseLike<{ count: number }> }
  project: { deleteMany(): PromiseLike<{ count: number }> }
  user: { deleteMany(): PromiseLike<{ count: number }> }
  deletedUser: { deleteMany(): PromiseLike<{ count: number }> }
}

/** True for a connection URL that names a test database ("punt_test..."). */
export function isTestDatabaseUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/^\//, '').startsWith('punt_test')
  } catch {
    return false
  }
}

/**
 * Delete every user, project and rate limit counter. Everything that belongs
 * to a user or a project (memberships, tickets, comments, sessions, agents,
 * ...) goes with it through the schema's cascades.
 *
 * @param databaseUrl - The URL `client` is connected to (DATABASE_URL)
 * @throws when `databaseUrl` does not name a test database
 */
export async function removeLeftoverTestData(
  client: LeftoverCleanupClient,
  databaseUrl: string | undefined,
): Promise<{ users: number; projects: number; rateLimits: number }> {
  if (!isTestDatabaseUrl(databaseUrl)) {
    throw new Error('Refusing to clean a database that is not a test database (punt_test...)')
  }
  const rateLimits = await client.rateLimit.deleteMany()
  const projects = await client.project.deleteMany()
  const users = await client.user.deleteMany()
  // The records of accounts deleted by an earlier run: tests use the ids again,
  // and an account cannot be deleted while a record with its id exists
  await client.deletedUser.deleteMany()
  return { users: users.count, projects: projects.count, rateLimits: rateLimits.count }
}
