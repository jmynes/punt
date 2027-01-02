/**
 * Load environment variables BEFORE any other imports
 * This file must be imported first in index.ts
 */
import { resolve } from 'node:path'
import { config } from 'dotenv'

// Load .env from parent directory (where the main PUNT app lives). Not when the
// caller gave both the key and the URL (the app's Claude CLI chat does): they
// come first anyway, and the file also holds the secrets of the app.
if (!process.env.PUNT_API_KEY || !process.env.PUNT_API_URL) {
  config({ path: resolve(import.meta.dirname, '../../.env'), quiet: true })
}
