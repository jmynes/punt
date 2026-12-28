/**
 * Permanent per-project sprint numbers.
 *
 * Every sprint gets the next number from its project's counter
 * (`Project.nextSprintNumber`) when it is created. The counter only ever
 * increases, so deleting a sprint leaves a gap rather than freeing its number.
 */

import type { Prisma } from '@/generated/prisma/client'

type Tx = Prisma.TransactionClient

/**
 * Take a row lock on the project so concurrent allocations and backfills for
 * the same project run one at a time. Held until the transaction ends.
 */
async function lockProject(tx: Tx, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`
}

/**
 * Give a number to every sprint in the project that does not have one yet
 * (rows created before numbering existed, or restored from an older backup),
 * in creation order, continuing after any numbers already used. Also brings
 * the project's counter up to date if it has fallen behind.
 *
 * Safe to call repeatedly. Returns how many sprints were numbered.
 */
export async function backfillSprintNumbers(tx: Tx, projectId: string): Promise<number> {
  await lockProject(tx, projectId)

  const unnumbered = await tx.sprint.findMany({
    where: { projectId, number: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })
  const project = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    select: { nextSprintNumber: true },
  })
  const highest = await tx.sprint.aggregate({ where: { projectId }, _max: { number: true } })

  // The counter can lag behind if numbered sprints were restored from a backup
  // that did not carry it; never start below the numbers already in use.
  let next = Math.max(project.nextSprintNumber, (highest._max.number ?? 0) + 1)
  for (const sprint of unnumbered) {
    await tx.sprint.update({ where: { id: sprint.id }, data: { number: next } })
    next += 1
  }

  if (next !== project.nextSprintNumber) {
    await tx.project.update({ where: { id: projectId }, data: { nextSprintNumber: next } })
  }
  return unnumbered.length
}

/**
 * Reserve the number for a sprint that is about to be created in the project.
 * Must run in the same transaction as the insert.
 */
export async function allocateSprintNumber(tx: Tx, projectId: string): Promise<number> {
  // Older sprints must be numbered first so the new one comes after them.
  await backfillSprintNumbers(tx, projectId)

  const project = await tx.project.update({
    where: { id: projectId },
    data: { nextSprintNumber: { increment: 1 } },
    select: { nextSprintNumber: true },
  })
  return project.nextSprintNumber - 1
}

/**
 * The number the next sprint created in the project would get, without
 * reserving it. Counts sprints that still need backfilling, since they are
 * numbered first.
 */
export async function peekNextSprintNumber(
  client: Pick<Tx, 'project' | 'sprint'>,
  projectId: string,
): Promise<number> {
  const [project, highest, unnumbered] = await Promise.all([
    client.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { nextSprintNumber: true },
    }),
    client.sprint.aggregate({ where: { projectId }, _max: { number: true } }),
    client.sprint.count({ where: { projectId, number: null } }),
  ])
  return Math.max(project.nextSprintNumber, (highest._max.number ?? 0) + 1) + unnumbered
}
