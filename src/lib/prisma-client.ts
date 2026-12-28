import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client'

/**
 * Used in place of a missing DATABASE_URL. `.invalid` never resolves (RFC 2606),
 * so the first query fails with an error naming this host instead of
 * node-postgres silently connecting to PGHOST/PGUSER or to localhost as the OS
 * user, which could be a different database entirely.
 */
export const MISSING_DATABASE_URL = 'postgresql://database-url-is-not-set.invalid:5432/none'

/** The URL to connect with: the given one, or a placeholder that cannot connect. */
export function resolveConnectionString(connectionString: string | undefined): string {
  return connectionString?.trim() ? connectionString : MISSING_DATABASE_URL
}

/**
 * Create a Prisma client backed by the node-postgres driver adapter.
 *
 * Prisma 7 has no built-in database driver: every client needs an adapter.
 * This is the one place that builds it, shared by the app (`src/lib/db.ts`),
 * the MCP server (`mcp/src/db.ts`) and the scripts in `prisma/` and `scripts/`.
 * Imports here are relative (no `@/` alias) so those callers can load it too.
 *
 * Prisma 7 no longer reads `.env` itself. Next.js and Vitest load it for the
 * app and tests; standalone scripts must `import 'dotenv/config'` first.
 *
 * Constructing the client does not connect, so this is safe to call where no
 * database exists (demo-mode builds). The first query fails instead.
 */
export function createPrismaClient(
  connectionString: string | undefined = process.env.DATABASE_URL,
): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: resolveConnectionString(connectionString),
    // node-postgres defaults differ from Prisma 6's built-in pool: it waits
    // forever for a connection and drops idle ones after 10s. These restore
    // Prisma 6's behaviour (10s to get a connection, 5 minutes idle).
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 300_000,
    // Idle pooled connections must not keep a finished script (or the MCP
    // server after its client disconnects) alive for those 5 minutes.
    allowExitOnIdle: true,
  })
  return new PrismaClient({ adapter })
}
