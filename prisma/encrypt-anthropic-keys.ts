/**
 * Encrypt the Anthropic API keys (User.anthropicApiKey) that are still stored
 * in plain text, from before the key was encrypted.
 *
 * Idempotent: an encrypted key is left alone. The app reads both forms, so it
 * may run before or after this. It has to see the same AUTH_SECRET (and
 * SESSION_ENCRYPTION_SECRET, if there is one) as the app.
 *
 * Run with: pnpm db:encrypt-anthropic-keys (or automatically via pnpm db:push)
 */

import 'dotenv/config'
import { encryptStoredAnthropicKeys } from '../src/lib/chat/anthropic-key'
import { createPrismaClient } from '../src/lib/prisma-client'

if (!process.env.AUTH_SECRET && !process.env.SESSION_ENCRYPTION_SECRET) {
  // The app would not find the key these were encrypted with
  console.warn('Anthropic API keys not checked: AUTH_SECRET is not set here')
  process.exit(0)
}

const prisma = createPrismaClient()

encryptStoredAnthropicKeys(prisma)
  .then(async (converted) => {
    console.log(
      converted > 0
        ? `Anthropic API keys encrypted: ${converted}`
        : 'Anthropic API keys already encrypted',
    )
    await prisma.$disconnect()
  })
  .catch(async (e) => {
    console.error('Failed to encrypt the stored Anthropic API keys:', e)
    await prisma.$disconnect()
    process.exit(1)
  })
