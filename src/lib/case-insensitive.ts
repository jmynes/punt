/**
 * Case-insensitive lookups of accounts by email address or username, and
 * case-insensitive searches.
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
  return { equals: escapeLikeWildcards(value), mode: 'insensitive' }
}

/**
 * A Prisma string filter for a search: the field contains `value` as typed,
 * ignoring case.
 *
 *   db.user.findMany({ where: { name: containsIgnoreCase(search) } })
 *
 * `{ contains, mode: 'insensitive' }` alone is `ILIKE '%value%'` with the
 * value's own `_` and `%` as wildcards: a search for "%" finds every row and
 * "a_b" finds "axb". A value ending in a backslash is an error in PostgreSQL.
 */
export function containsIgnoreCase(value: string): { contains: string; mode: 'insensitive' } {
  return { contains: escapeLikeWildcards(value), mode: 'insensitive' }
}

/** `value` with the characters LIKE reads specially (`\`, `%`, `_`) escaped. */
function escapeLikeWildcards(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&')
}
