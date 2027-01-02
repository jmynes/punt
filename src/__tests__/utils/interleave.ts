/**
 * Two changes that meet, in a chosen order, for tests against the real
 * database: the first is made and not yet committed when the second arrives.
 */

import type { Prisma } from '@/generated/prisma/client'
import { db } from '@/lib/db'
import { lockProject } from '@/lib/ticket-number'

/** How many queries of this database wait for a lock somebody else holds. */
async function countWaiting(): Promise<number> {
  const [{ waiting }] = await db.$queryRaw<Array<{ waiting: bigint }>>`
    SELECT COUNT(*) AS "waiting" FROM pg_stat_activity
    WHERE "datname" = current_database() AND "wait_event_type" = 'Lock'`
  return Number(waiting)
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
      while (!answered && (await countWaiting()) === 0) {
        if (Date.now() > deadline) throw new Error('The request neither waits nor answers')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    },
    { maxWait: 20_000, timeout: 30_000 },
  )
  return answer as Promise<T>
}

/**
 * Two operations that need the same row, in a chosen order. The row is locked
 * while both arrive: `second` starts once `first` waits for it, and the lock
 * is released once both wait. PostgreSQL hands a row to those who wait for it
 * in the order they came, so `first` has it first, however slow the machine.
 *
 * @param lock takes the lock on the row
 * @returns both answers
 */
export async function inTurn<A, B>(
  lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const started: Promise<unknown>[] = []
  await db.$transaction(
    async (tx) => {
      await lock(tx)
      for (const operation of [first, second]) {
        let answered = false
        const answer = operation().finally(() => {
          answered = true
        })
        started.push(answer)
        // A failure is reported below, by whoever awaits the answers
        answer.catch(() => {})
        const deadline = Date.now() + 30_000
        while ((await countWaiting()) < started.length) {
          if (answered) throw new Error('An operation finished without waiting for the row')
          if (Date.now() > deadline) throw new Error('An operation never asked for the row')
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
    },
    { maxWait: 20_000, timeout: 90_000 },
  )
  return (await Promise.all(started)) as [A, B]
}
