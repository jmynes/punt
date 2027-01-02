/**
 * Snapshots of tickets for undo: everything a ticket is, captured by the
 * server when it deletes the ticket, and written back by the server when the
 * delete is undone.
 *
 * The snapshot travels to the client and back inside a signed undo token
 * (`@/lib/undo-token`), so what is restored is exactly what this module
 * captured: every column of the ticket and every row that hangs off it, with
 * their ids, authors and timestamps.
 *
 * A restored ticket looks as it would if it had never been deleted. Rows that
 * were deleted in the meantime are not brought back with it: a label, sprint,
 * parent or user that no longer exists is left out, exactly as the database
 * would have dropped the reference from a ticket that was still there, and
 * the caller is told what was left out. A missing reference never fails the
 * restore.
 *
 * IMPORTANT: server-side only.
 */

import type {
  Attachment,
  Comment,
  Prisma,
  Ticket,
  TicketActivity,
  TicketEdit,
  TicketLink,
  TicketSprintHistory,
  TicketWatcher,
} from '@/generated/prisma/client'
import { claimTicketNumbers } from '@/lib/ticket-number'
import { placeTickets } from '@/lib/ticket-positions'
import { restoredRankPlacements } from '@/lib/ticket-restore-rank'
import { keepUploads } from '@/lib/upload-access'
import { extractUploadPaths } from '@/lib/upload-paths'

type Tx = Prisma.TransactionClient

/**
 * Version of `TicketSnapshot`, carried by every ticket undo token. A token
 * lives for a day, so one can be issued by the code before a deploy and
 * redeemed by the code after it; a snapshot of another version is refused
 * (410) instead of being written back with columns missing or misread.
 *
 * Raise it whenever the shape of a snapshot changes: a column added to,
 * removed from or retyped in Ticket or any model whose rows a snapshot holds,
 * or a field of `TicketSnapshot` itself. A test compares the shape with the
 * one recorded for this version (restore/__tests__/route.db.test.ts) and fails
 * until both are updated.
 */
export const TICKET_SNAPSHOT_VERSION = 2

/**
 * What a snapshot holds for each model that refers to a ticket, by model name.
 * Every model with a relation to Ticket must be listed (a test checks the
 * schema against this), so a new one cannot be forgotten:
 *
 * - a `TicketSnapshot` key: its rows are captured and restored
 * - `'reference'`: the ticket only points at it; the id is a ticket column
 */
export const TICKET_SNAPSHOT_RELATIONS = {
  Comment: 'comments',
  Attachment: 'attachments',
  TicketWatcher: 'watchers',
  TicketLink: 'links',
  TicketSprintHistory: 'sprintHistory',
  TicketActivity: 'activities',
  TicketEdit: 'edits',
  Label: 'labels',
  // Subtasks point at their parent: `childIds`. The parent is the `parentId` column.
  Ticket: 'childIds',
  Project: 'reference',
  Column: 'reference',
  User: 'reference',
  Sprint: 'reference',
  Agent: 'reference',
} as const satisfies Record<string, keyof TicketSnapshot | 'reference'>

/** Names of the things a ticket referred to, for telling the user what was dropped. */
interface SnapshotNames {
  projectKey: string
  column: string
  sprint: string | null
  /** Whether the ticket's sprint was already completed when it was deleted */
  sprintCompleted: boolean
  parentNumber: number | null
  assignee: string | null
}

export interface TicketSnapshot {
  /** Every column of the ticket row */
  ticket: Ticket
  labels: Array<{ id: string; name: string }>
  watchers: TicketWatcher[]
  comments: Comment[]
  attachments: Attachment[]
  /** Links in both directions */
  links: TicketLink[]
  sprintHistory: TicketSprintHistory[]
  activities: TicketActivity[]
  edits: TicketEdit[]
  /** Subtasks of the ticket: deleting it detaches them, restoring re-attaches them */
  childIds: string[]
  /**
   * The ticket directly above this one in the project when it was deleted
   * (null: it was the first). The restored ticket goes back below it, see
   * `ticket-restore-rank.ts`.
   */
  rankAboveId: string | null
  /**
   * Activity entries the delete wrote on tickets this one was blocking
   * ("blocker deleted", "unblocked"). Filled in by the delete after the
   * snapshot is taken; restoring the ticket takes them back.
   */
  blockedTicketActivityIds: string[]
  names: SnapshotNames
}

/** What was left out of one restored ticket, as phrases: `without label "x"`. */
export interface TicketRestoreNote {
  ticketId: string
  /** The ticket's key, e.g. PUNT-12 */
  key: string
  notes: string[]
}

export interface TicketRestoreResult {
  /** Ids of the restored tickets, in the order the snapshots were given */
  ticketIds: string[]
  /** One entry per ticket that came back without something it had */
  notes: TicketRestoreNote[]
  /** Other tickets that changed: re-attached subtasks and tickets linked again */
  touchedTicketIds: string[]
}

/**
 * Read everything about a ticket. Call in the transaction that deletes it, so
 * the snapshot is what the delete removes.
 *
 * @returns null when the ticket does not exist in the project
 */
export async function captureTicketSnapshot(
  tx: Tx,
  projectId: string,
  ticketId: string,
): Promise<TicketSnapshot | null> {
  const found = await tx.ticket.findFirst({
    where: { id: ticketId, projectId },
    include: {
      labels: { select: { id: true, name: true } },
      watchers: true,
      comments: true,
      attachments: true,
      linkedFrom: true,
      linkedTo: true,
      sprintHistory: true,
      activities: true,
      editHistory: true,
      subtasks: { select: { id: true } },
      project: { select: { key: true } },
      column: { select: { name: true } },
      sprint: { select: { name: true, status: true } },
      parent: { select: { number: true } },
      assignee: { select: { name: true } },
    },
  })
  if (!found) return null

  const {
    labels,
    watchers,
    comments,
    attachments,
    linkedFrom,
    linkedTo,
    sprintHistory,
    activities,
    editHistory,
    subtasks,
    project,
    column,
    sprint,
    parent,
    assignee,
    ...ticket
  } = found

  const rankAbove = await tx.ticket.findFirst({
    where: { projectId, order: { lt: ticket.order } },
    orderBy: [{ order: 'desc' }, { updatedAt: 'desc' }, { number: 'desc' }],
    select: { id: true },
  })

  return {
    ticket,
    labels,
    watchers,
    comments,
    attachments,
    links: [...linkedFrom, ...linkedTo],
    sprintHistory,
    activities,
    edits: editHistory,
    childIds: subtasks.map((s) => s.id),
    rankAboveId: rankAbove?.id ?? null,
    blockedTicketActivityIds: [],
    names: {
      projectKey: project.key,
      column: column.name,
      sprint: sprint?.name ?? null,
      sprintCompleted: sprint?.status === 'completed',
      parentNumber: parent?.number ?? null,
      assignee: assignee?.name ?? null,
    },
  }
}

/** Snapshots ordered so that a ticket comes after its parent when both are restored. */
function parentsFirst(snapshots: TicketSnapshot[]): TicketSnapshot[] {
  const byId = new Map(snapshots.map((s) => [s.ticket.id, s]))
  const ordered: TicketSnapshot[] = []
  const seen = new Set<string>()
  const visit = (snapshot: TicketSnapshot) => {
    if (seen.has(snapshot.ticket.id)) return
    seen.add(snapshot.ticket.id)
    const parent = snapshot.ticket.parentId ? byId.get(snapshot.ticket.parentId) : undefined
    if (parent) visit(parent)
    ordered.push(snapshot)
  }
  for (const snapshot of snapshots) visit(snapshot)
  return ordered
}

/** Ids of the tickets above a ticket: its parent, the parent's parent, and so on. */
async function ancestorIds(tx: Tx, ticketId: string): Promise<Set<string>> {
  const ancestors = new Set<string>()
  let currentId: string | null = ticketId
  while (currentId) {
    const current: { parentId: string | null } | null = await tx.ticket.findUnique({
      where: { id: currentId },
      select: { parentId: true },
    })
    const parentId: string | null = current?.parentId ?? null
    // A loop that already exists ends the walk
    if (!parentId || ancestors.has(parentId)) break
    ancestors.add(parentId)
    currentId = parentId
  }
  return ancestors
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`
}

/**
 * Write deleted tickets back, exactly as they were captured, under their own
 * ids and numbers. All of them or none: run inside one transaction, started
 * with `ticketAllocationTransactionOptions(snapshots.length)`. Locks the
 * project until the transaction ends.
 *
 * @throws TicketRestoreConflictError when a ticket's number or id is in use
 */
export async function restoreTicketSnapshots(
  tx: Tx,
  projectId: string,
  captured: TicketSnapshot[],
): Promise<TicketRestoreResult> {
  if (captured.some((s) => s.ticket.projectId !== projectId)) {
    throw new Error('A ticket snapshot belongs to another project')
  }

  // Tickets deleted together are deleted one by one. A subtask deleted after
  // its parent was detached by the parent's delete first, so its own snapshot
  // has no parent while the parent's still lists it: put the two back together.
  const capturedById = new Map(captured.map((s) => [s.ticket.id, s]))
  const detachedFrom = new Map<string, string>()
  for (const parent of captured) {
    if (parent.ticket.type === 'subtask') continue
    for (const childId of parent.childIds) {
      if (capturedById.get(childId)?.ticket.parentId === null) {
        detachedFrom.set(childId, parent.ticket.id)
      }
    }
  }
  const snapshots = captured.map((s) => {
    const parentId = detachedFrom.get(s.ticket.id)
    return parentId ? { ...s, ticket: { ...s.ticket, parentId } } : s
  })

  // Locks the project; refuses numbers and ids that are taken
  await claimTicketNumbers(
    tx,
    projectId,
    snapshots.map((s) => ({ id: s.ticket.id, number: s.ticket.number })),
  )

  const restoredIds = new Set(snapshots.map((s) => s.ticket.id))
  const unique = (ids: Array<string | null | undefined>) => [
    ...new Set(ids.filter((id): id is string => !!id)),
  ]

  // What still exists of everything the snapshots refer to. One query after
  // the other: a transaction has a single connection.
  const columns = await tx.column.findMany({
    where: { projectId },
    select: { id: true, name: true },
    orderBy: { order: 'asc' },
  })
  const columnIds = new Set(columns.map((c) => c.id))

  const userIds = unique(
    snapshots.flatMap((s) => [
      s.ticket.assigneeId,
      s.ticket.creatorId,
      ...s.watchers.map((w) => w.userId),
      ...s.comments.map((c) => c.authorId),
      ...s.attachments.map((a) => a.uploaderId),
      ...s.activities.map((a) => a.userId),
      ...s.edits.map((e) => e.userId),
    ]),
  )
  const users =
    userIds.length > 0
      ? await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true } })
      : []
  const existingUsers = new Set(users.map((u) => u.id))

  const sprintIds = unique(
    snapshots.flatMap((s) => [
      s.ticket.sprintId,
      s.ticket.carriedFromSprintId,
      ...s.sprintHistory.map((h) => h.sprintId),
    ]),
  )
  const sprints =
    sprintIds.length > 0
      ? await tx.sprint.findMany({
          where: { id: { in: sprintIds }, projectId },
          select: { id: true, status: true },
        })
      : []
  const sprintStatus = new Map(sprints.map((s) => [s.id, s.status]))

  const labelIds = unique(snapshots.flatMap((s) => s.labels.map((l) => l.id)))
  const labels =
    labelIds.length > 0
      ? await tx.label.findMany({
          where: { id: { in: labelIds }, projectId },
          select: { id: true },
        })
      : []
  const existingLabels = new Set(labels.map((l) => l.id))

  const agentIds = unique(snapshots.map((s) => s.ticket.createdByAgentId))
  const agents =
    agentIds.length > 0
      ? await tx.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true } })
      : []
  const existingAgents = new Set(agents.map((a) => a.id))

  // Other tickets the snapshots refer to: parents, subtasks, link partners
  const otherTicketIds = unique(
    snapshots.flatMap((s) => [
      s.ticket.parentId,
      ...s.childIds,
      ...s.links.flatMap((l) => [l.fromTicketId, l.toTicketId]),
    ]),
  ).filter((id) => !restoredIds.has(id))
  const otherTickets =
    otherTicketIds.length > 0
      ? await tx.ticket.findMany({
          where: { id: { in: otherTicketIds }, projectId },
          select: { id: true, type: true, parentId: true },
        })
      : []
  const existingTickets = new Map(otherTickets.map((t) => [t.id, t]))
  const snapshotById = new Map(snapshots.map((s) => [s.ticket.id, s]))

  const notesByTicket = new Map<string, string[]>()

  for (const snapshot of parentsFirst(snapshots)) {
    const { names } = snapshot
    const notes: string[] = []
    const row: Ticket = { ...snapshot.ticket }

    if (!columnIds.has(row.columnId)) {
      const fallback = columns[0]
      if (!fallback) throw new Error(`Project ${projectId} has no columns`)
      row.columnId = fallback.id
      notes.push(`in "${fallback.name}" (its column "${names.column}" was deleted)`)
    }

    if (row.assigneeId && !existingUsers.has(row.assigneeId)) {
      row.assigneeId = null
      notes.push(`without its assignee${names.assignee ? ` ${names.assignee}` : ''} (deleted)`)
    }
    if (row.creatorId && !existingUsers.has(row.creatorId)) {
      // Deleted since: the ticket still says who reported it, as it would if it
      // had been there when the account was deleted (see @/lib/deleted-users)
      row.deletedCreatorId = row.creatorId
      row.creatorId = null
    }

    if (row.sprintId) {
      const status = sprintStatus.get(row.sprintId)
      const sprintName = names.sprint ? ` "${names.sprint}"` : ''
      if (status === undefined) {
        row.sprintId = null
        notes.push(`without its sprint${sprintName} (deleted)`)
      } else if (status === 'completed' && !names.sprintCompleted && !row.resolution) {
        // The sprint was closed while the ticket was gone. An unresolved
        // ticket cannot join a completed sprint: it would be visible nowhere.
        row.sprintId = null
        notes.push(`in the backlog (its sprint${sprintName} was completed)`)
      }
    }
    if (row.carriedFromSprintId && !sprintStatus.has(row.carriedFromSprintId)) {
      row.carriedFromSprintId = null
    }

    if (row.parentId) {
      const restoredParent = snapshotById.get(row.parentId)
      const parent = existingTickets.get(row.parentId)
      const parentType = restoredParent?.ticket.type ?? parent?.type
      if (parentType === undefined || parentType === 'subtask') {
        row.parentId = null
        const parentKey =
          names.parentNumber !== null ? ` ${names.projectKey}-${names.parentNumber}` : ''
        notes.push(
          `without its parent${parentKey} (${parentType === undefined ? 'deleted' : 'now a subtask'})`,
        )
      }
    }

    // Agent rows go away when a key is rotated; the snapshot columns keep the history
    if (row.createdByAgentId && !existingAgents.has(row.createdByAgentId)) {
      row.createdByAgentId = null
    }

    const keptLabels = snapshot.labels.filter((l) => existingLabels.has(l.id))
    for (const label of snapshot.labels) {
      if (!existingLabels.has(label.id)) notes.push(`without label "${label.name}" (deleted)`)
    }

    await tx.ticket.create({
      data: {
        ...row,
        labels:
          keptLabels.length > 0 ? { connect: keptLabels.map(({ id }) => ({ id })) } : undefined,
      },
      select: { id: true },
    })

    // Watcher entries of users who were deleted since went with them
    const watchers = snapshot.watchers.filter((w) => existingUsers.has(w.userId))
    if (watchers.length > 0) await tx.ticketWatcher.createMany({ data: watchers })
    if (watchers.length < snapshot.watchers.length) {
      notes.push(
        `without ${count(snapshot.watchers.length - watchers.length, 'watcher')} (deleted)`,
      )
    }

    // What a user wrote stays when their account is deleted, attributed to the
    // record of the deleted account. The same goes for a ticket that was in a
    // snapshot at that moment: its comments, attachments and activity entries
    // come back pointing at the record instead of the user.
    if (snapshot.comments.length > 0) {
      await tx.comment.createMany({
        data: snapshot.comments.map((c) =>
          c.authorId && !existingUsers.has(c.authorId)
            ? { ...c, authorId: null, deletedAuthorId: c.authorId }
            : c,
        ),
      })
    }

    if (snapshot.attachments.length > 0) {
      await tx.attachment.createMany({
        data: snapshot.attachments.map((a) =>
          a.uploaderId && !existingUsers.has(a.uploaderId)
            ? { ...a, uploaderId: null, deletedUploaderId: a.uploaderId }
            : a,
        ),
      })
    }

    const history = snapshot.sprintHistory.filter((h) => sprintStatus.has(h.sprintId))
    if (history.length > 0) await tx.ticketSprintHistory.createMany({ data: history })

    if (snapshot.activities.length > 0) {
      await tx.ticketActivity.createMany({
        data: snapshot.activities.map((a) =>
          a.userId && !existingUsers.has(a.userId)
            ? { ...a, userId: null, deletedUserId: a.userId }
            : a,
        ),
      })
    }

    const edits = snapshot.edits.filter((e) => existingUsers.has(e.userId))
    if (edits.length > 0) await tx.ticketEdit.createMany({ data: edits })

    notesByTicket.set(row.id, notes)
  }

  // Positions. Each ticket is back on the rank it had (`order`), which is
  // right unless tickets were placed in the meantime: then it is put below
  // the ticket it was below. Naming a ticket in a placement counts as an
  // update of it, which a restore is not: put its `updatedAt` back.
  const ranks = await tx.ticket.findMany({
    where: { projectId },
    select: { id: true, columnId: true, order: true, updatedAt: true, number: true },
  })
  const placements = restoredRankPlacements(
    ranks.filter((ticket) => !restoredIds.has(ticket.id)),
    ranks
      .filter((ticket) => restoredIds.has(ticket.id))
      .map((ticket) => ({ ...ticket, rankAboveId: snapshotById.get(ticket.id)?.rankAboveId })),
  )
  if (placements.length > 0) {
    await placeTickets(tx, projectId, placements)
    const placedIds = placements.flatMap((placement) => placement.ticketIds)
    const updatedAt = placedIds.map(
      (id) => snapshotById.get(id)?.ticket.updatedAt.toISOString() ?? null,
    )
    await tx.$executeRaw`
      UPDATE "Ticket" AS t
      SET "updatedAt" = v.updated_at::timestamp(3)
      FROM unnest(${placedIds}::text[], ${updatedAt}::text[]) AS v(id, updated_at)
      WHERE t.id = v.id AND t."projectId" = ${projectId} AND v.updated_at IS NOT NULL
    `
  }

  const touched = new Set<string>()

  // Links, once every restored ticket exists. A link between two restored
  // tickets is in both snapshots; a link whose other end is gone is dropped.
  const links = new Map<string, TicketLink>()
  for (const snapshot of snapshots) {
    let lost = 0
    for (const link of snapshot.links) {
      const otherId = link.fromTicketId === snapshot.ticket.id ? link.toTicketId : link.fromTicketId
      if (restoredIds.has(otherId) || existingTickets.has(otherId)) {
        links.set(link.id, link)
        if (!restoredIds.has(otherId)) touched.add(otherId)
      } else {
        lost++
      }
    }
    if (lost > 0) {
      notesByTicket
        .get(snapshot.ticket.id)
        ?.push(`without ${count(lost, 'link')} to deleted tickets`)
    }
  }
  if (links.size > 0) {
    // The same two tickets may have been linked again by hand in the meantime
    await tx.ticketLink.createMany({ data: [...links.values()], skipDuplicates: true })
  }

  // Subtasks: deleting the parent detached them. Re-attach those that are
  // still without a parent. A plain UPDATE, so their `updatedAt` stays as it is.
  for (const snapshot of snapshots) {
    if (snapshot.ticket.type === 'subtask') continue
    const candidates = snapshot.childIds.filter((id) => existingTickets.get(id)?.parentId === null)
    if (candidates.length === 0) continue
    // A former subtask may have become an ancestor of this ticket's parent in
    // the meantime: attaching it again would close a loop
    const ancestors = await ancestorIds(tx, snapshot.ticket.id)
    const orphans = candidates.filter((id) => !ancestors.has(id))
    if (orphans.length === 0) continue
    await tx.$executeRaw`
      UPDATE "Ticket" SET "parentId" = ${snapshot.ticket.id}
      WHERE id = ANY(${orphans}::text[]) AND "projectId" = ${projectId} AND "parentId" IS NULL
    `
    for (const id of orphans) touched.add(id)
  }

  // The deletes told the tickets these were blocking that their blocker was
  // gone. It is back: take those entries out of their history again. Last, so
  // that an entry restored with one of these tickets is taken back as well.
  const blockedTicketActivityIds = snapshots.flatMap((s) => s.blockedTicketActivityIds)
  if (blockedTicketActivityIds.length > 0) {
    await tx.ticketActivity.deleteMany({
      where: { id: { in: blockedTicketActivityIds }, ticket: { projectId } },
    })
  }

  // Files the tickets use are in use again: attached, or embedded in a
  // description, a comment or the history
  await keepUploads(tx, extractUploadPaths(JSON.stringify(snapshots)))

  const notes: TicketRestoreNote[] = []
  for (const snapshot of snapshots) {
    const ticketNotes = notesByTicket.get(snapshot.ticket.id) ?? []
    if (ticketNotes.length > 0) {
      notes.push({
        ticketId: snapshot.ticket.id,
        key: `${snapshot.names.projectKey}-${snapshot.ticket.number}`,
        notes: ticketNotes,
      })
    }
  }

  return {
    ticketIds: snapshots.map((s) => s.ticket.id),
    notes,
    touchedTicketIds: [...touched],
  }
}
