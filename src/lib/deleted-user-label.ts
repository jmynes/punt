/**
 * How a deleted user is named, and what the API says about one. No database
 * access here: the web client and the server both use this. The records
 * themselves are read and written by `@/lib/deleted-users`.
 */

/** What everybody may know about a deleted user. */
export interface DeletedUserSummary {
  /** The id the user had. */
  id: string
  /** Their name when the account was deleted; null once the record was erased. */
  name: string | null
}

/** The whole record: for system administrators only. */
export interface DeletedUserRecord {
  id: string
  name: string
  username: string
  email: string | null
  avatarColor: string | null
  /** When the account was created. */
  joinedAt: string
  deletedAt: string
  /** The administrator who deleted the account; null when the user did. */
  deletedByName: string | null
}

/** The label of a deleted user nobody knows the name of any more. */
export const DELETED_USER_LABEL = 'Deleted user'

/**
 * A deleted user in plain text, for places without styling: exports, emails,
 * `title` and aria text.
 */
export function deletedUserText(user: { name: string | null }): string {
  return user.name ? `${user.name} (deleted user)` : DELETED_USER_LABEL
}
