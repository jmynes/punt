/**
 * `User.anthropicApiKey`: the user's own Anthropic API key, encrypted.
 *
 * Databases and backups from before the key was encrypted hold it as it was
 * typed. Such a value is still read, and `pnpm db:push` and the import of a
 * backup encrypt it. The two forms cannot be confused: a key starts with
 * "sk-ant-", and the encrypted form is base64, which has no "-".
 */

import type { PrismaClient } from '@/generated/prisma/client'
import { decryptSession, encryptSession } from './encryption'

const KEY_PREFIX = 'sk-ant-'

/** What to store for a key the user entered. */
export function encryptAnthropicKey(apiKey: string): string {
  return encryptSession(apiKey)
}

/**
 * The key behind a stored value. Null when there is none, and when it was
 * encrypted with another server's secret: the user then has to enter it again.
 */
export function readAnthropicKey(stored: string | null | undefined): string | null {
  if (!stored) return null
  if (stored.startsWith(KEY_PREFIX)) return stored
  try {
    return decryptSession(stored)
  } catch {
    return null
  }
}

/** The value of a backup as it is to be stored: a key in plain text is encrypted. */
export function storedFormOfAnthropicKey(
  value: string | null | undefined,
): string | null | undefined {
  return value?.startsWith(KEY_PREFIX) ? encryptAnthropicKey(value) : value
}

/** Encrypt every key that is still stored in plain text. Returns how many were. */
export async function encryptStoredAnthropicKeys(
  prisma: Pick<PrismaClient, 'user'>,
): Promise<number> {
  const users = await prisma.user.findMany({
    where: { anthropicApiKey: { startsWith: KEY_PREFIX } },
    select: { id: true, anthropicApiKey: true },
  })
  let converted = 0
  for (const { id, anthropicApiKey } of users) {
    if (!anthropicApiKey) continue
    // Only if it is still that key: the user may be saving another one.
    const { count } = await prisma.user.updateMany({
      where: { id, anthropicApiKey },
      data: { anthropicApiKey: encryptAnthropicKey(anthropicApiKey) },
    })
    converted += count
  }
  return converted
}
