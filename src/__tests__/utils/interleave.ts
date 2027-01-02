/**
 * Two changes that meet, in a chosen order, for tests against the real
 * database: the first is made and not yet committed when the second arrives.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { lockProject } from '@/lib/ticket-number'

/** Whether a query of this database waits for a lock somebody else holds. */
async function somebodyWaits(): Promise<boolean> {
  const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`
    SELECT COUNT(*) AS "waiting" FROM pg_stat_activity
    WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
  return waiting > BigInt(0)
}

/**
 * Make `change` under the project's lock, as a request would, and send
 * `request` before it is committed. The commit follows once the request waits
 * for the change, or has been answered without waiting.
 *
 * @returns the answer to `request`
 */
export async function requestDuringChange<T>(
  projectId: string,
  change: (tx: Prisma.TransactionClient) => Promise<unknown>,
  request: () => Promise<T>,
): Promise<T> {
  let answer: Promise<T> | undefined
  await db.$transaction(
    async (tx) => {
      await lockProject(tx, projectId)
      await change(tx)
      let answered = false
      answer = request().finally(() => {
        answered = true
      })
      const deadline = Date.now() + 15_000
      while (!answered && !(await somebodyWaits())) {
        if (Date.now() > deadline) throw new Error('The request neither waits nor answers')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    { maxWait: 20_000, timeout: 30_000 },
  )
  return answer as Promise<T>
}
