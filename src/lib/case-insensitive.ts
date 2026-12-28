/**
 * Case-insensitive lookups of accounts by email address or username.
 *
 * Both are stored as the user wrote them ("Bob@Example.com") and are unique
 * regardless of case (see `custom-indexes.ts`), so a lookup has to ignore
 * case too: lowercasing the input and comparing exactly never finds that
 * account.
 */

/**
 * A Prisma string filter that matches `value` exactly, ignoring case:
 *
 *   db.user.findFirst({ where: { email: equalsIgnoreCase(email) } })
 *
 * `{ equals, mode: 'insensitive' }` alone is not exact. Prisma compiles it to
 * `ILIKE`, which reads `_` and `%` in the value as wildcards: "a_b@x.org"
 * would also find "axb@x.org". They are escaped here.
 */
export function equalsIgnoreCase(value: string): { equals: string; mode: 'insensitive' } {
  return { equals: value.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' }
}
