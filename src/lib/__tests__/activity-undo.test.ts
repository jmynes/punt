/**
 * The activity undo token: what it holds, and the version that names its
 * shape. What the server does with one is tested against the database in
 * src/lib/actions/__tests__/activity-undo-parity.db.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  activityFieldName,
  issueActivityUndoToken,
  verifyActivityUndoTokens,
} from '../activity-undo'
import {
  ACTIVITY_UNDO_VERSION,
  type ActivityUndoData,
  issueUndoToken,
  UndoTokenError,
} from '../undo-token'

const BINDING = { projectId: 'project-1', userId: 'user-1' }

/**
 * The shape of `ActivityUndoData` at each version of it. Never edit a
 * recorded version: add the new shape under the new version.
 */
const ACTIVITY_UNDO_SHAPES: Record<number, { data: string; change?: string }> = {
  // Named the entries only; redeemed by an endpoint that deleted them
  // without reverting anything, which is gone
  1: { data: 'activityIds groupId ticketId' },
  2: { data: 'activityIds changes groupId ticketId', change: 'field from to' },
}

const keys = (value: object | undefined) =>
  Object.keys(value ?? {})
    .sort()
    .join(' ')

function issue(overrides: Partial<Parameters<typeof issueActivityUndoToken>[0]> = {}) {
  return issueActivityUndoToken({
    ...BINDING,
    ticketId: 'ticket-1',
    activityIds: ['activity-1'],
    groupId: null,
    changes: [{ field: 'priority', oldValue: 'medium', newValue: 'high' }],
    ...overrides,
  })
}

const read = (token: string | null, binding = BINDING) =>
  verifyActivityUndoTokens(token === null ? [] : [token], binding).map((verified) => verified.data)

beforeEach(() => {
  vi.stubEnv('AUTH_SECRET', 'test-secret-for-undo-tokens')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('the activity undo token', () => {
  it('has the shape recorded for its version: a change of shape needs a new version', () => {
    const [data] = read(issue())

    // A token issued before a deploy can come back after it. If this fails,
    // ActivityUndoData changed shape: raise ACTIVITY_UNDO_VERSION, so that
    // tokens of the old shape are refused instead of misread, and record the
    // new shape under the new version.
    expect(
      { data: keys(data), change: keys(data.changes[0]) },
      `ActivityUndoData no longer has the shape recorded for version ${ACTIVITY_UNDO_VERSION}`,
    ).toEqual(ACTIVITY_UNDO_SHAPES[ACTIVITY_UNDO_VERSION])
  })

  it('says which ticket, which entries, and what the change was', () => {
    const token = issue({
      activityIds: [],
      groupId: 'group-1',
      changes: [
        { field: 'columnId', oldValue: 'todo', newValue: 'done' },
        { field: 'resolution', oldValue: null, newValue: 'Done' },
        { field: 'dueDate', oldValue: undefined, newValue: new Date('2026-03-01T00:00:00.000Z') },
      ],
    })

    expect(read(token)).toEqual([
      {
        ticketId: 'ticket-1',
        activityIds: [],
        groupId: 'group-1',
        changes: [
          { field: 'columnId', from: 'todo', to: 'done' },
          { field: 'resolution', from: null, to: 'Done' },
          { field: 'dueDate', from: null, to: new Date('2026-03-01T00:00:00.000Z') },
        ],
      } satisfies ActivityUndoData,
    ])
  })

  it('leaves out what is not history: the rank, and the dates the server keeps itself', () => {
    const [data] = read(
      issue({
        changes: [
          { field: 'resolution', oldValue: null, newValue: 'Done' },
          { field: 'resolvedAt', oldValue: null, newValue: new Date() },
          { field: 'order', oldValue: 1, newValue: 4 },
          { field: 'updatedAt', oldValue: new Date(0), newValue: new Date() },
        ],
      }),
    )

    expect(data.changes.map((change) => change.field)).toEqual(['resolution'])
  })

  it('is not issued for a change that wrote no entries', () => {
    expect(issue({ activityIds: [], groupId: null })).toBeNull()
  })

  it('is refused when it was made by another version of the app', () => {
    const old = issueUndoToken(
      { kind: 'activity', ...BINDING, version: ACTIVITY_UNDO_VERSION - 1 },
      { ticketId: 'ticket-1', activityIds: ['activity-1'], groupId: null },
    )

    expect(() => read(old)).toThrowError(UndoTokenError)
    expect(() => read(old)).toThrowError(expect.objectContaining({ status: 410 }))
  })

  it("is refused for another user, another project, and when it is another kind's token", () => {
    const token = issue()
    const restore = issueUndoToken(
      { kind: 'ticket', ...BINDING, version: ACTIVITY_UNDO_VERSION },
      { ticketId: 'ticket-1' },
    )

    expect(() => read(token, { ...BINDING, userId: 'user-2' })).toThrowError(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => read(token, { ...BINDING, projectId: 'project-2' })).toThrowError(
      expect.objectContaining({ status: 403 }),
    )
    expect(() => read(restore)).toThrowError(expect.objectContaining({ status: 400 }))
    expect(() => read('not-a-token')).toThrowError(expect.objectContaining({ status: 400 }))
  })

  it('a request without tokens has none', () => {
    expect(verifyActivityUndoTokens(undefined, BINDING)).toEqual([])
  })
})

describe('activityFieldName', () => {
  it('names a field as the history does', () => {
    expect(['columnId', 'assigneeId', 'sprintId', 'priority'].map(activityFieldName)).toEqual([
      'status',
      'assignee',
      'sprint',
      'priority',
    ])
  })
})
