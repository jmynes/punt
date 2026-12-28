import type { PrismaClient } from '../../src/generated/prisma/client.js'
import { createPrismaClient } from '../../src/lib/prisma-client.js'

// Use a singleton pattern for the Prisma client
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

export const db = globalForPrisma.prisma ?? createPrismaClient()

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = db
}
