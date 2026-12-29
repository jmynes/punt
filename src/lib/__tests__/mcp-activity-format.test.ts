import { describe, expect, it } from 'vitest'
import { formatTicketActivity } from '../../../mcp/src/utils'

const jordan = {
  id: 'u1',
  username: 'jordan',
  name: 'Jordan Mynes',
  email: 'jordan@example.com',
  avatar: null,
  avatarColor: null,
}

const sam = {
  id: 'u2',
  username: 'sam',
  name: 'Sam Rivers',
  email: 'sam@example.com',
  avatar: null,
  avatarColor: null,
}

const column = (name: string) => JSON.stringify({ name, icon: 'circle', color: '#22c55e' })

const page = (entries: Parameters<typeof formatTicketActivity>[1]['entries']) => ({
  entries,
  hasMore: false,
  nextCursor: null,
})

describe('MCP formatTicketActivity', () => {
  it('says so when a ticket has no activity', () => {
    expect(formatTicketActivity('PUNT-1', page([]))).toBe('No activity on **PUNT-1**')
  })

  it('formats a single change as timestamp, actor, action, field and old → new', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          agent: null,
          action: 'priority_changed',
          field: 'priority',
          oldValue: 'low',
          newValue: 'high',
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).toContain(
      '- 2026-12-01 10:15 UTC | Jordan Mynes | priority changed | priority: low → high',
    )
  })

  it('renders status values stored as JSON by their column name', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'moved',
          field: 'status',
          oldValue: column('To Do'),
          newValue: column('In Progress'),
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).toContain('| moved | status: To Do → In Progress')
    expect(out).not.toContain('#22c55e')
    expect(out).not.toContain('{')
  })

  it('renders assignee values by name, whether resolved objects or legacy JSON', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'assigned',
          field: 'assignee',
          oldValue: JSON.stringify({ id: 'u9', name: 'Old Hand', username: 'old' }),
          newValue: sam,
          createdAt: '2026-12-01T10:15:00.000Z',
        },
        {
          type: 'activity',
          id: 'a2',
          user: jordan,
          action: 'assigned',
          field: 'assignee',
          oldValue: sam,
          newValue: null,
          createdAt: '2026-12-01T10:20:00.000Z',
        },
      ]),
    )
    expect(out).toContain('| assigned | assignee: Old Hand → Sam Rivers')
    expect(out).toContain('| assigned | assignee: Sam Rivers → none')
  })

  it('shows entries without a field or values as the bare action', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'created',
          field: null,
          oldValue: null,
          newValue: null,
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).toContain('- 2026-12-01 10:15 UTC | Jordan Mynes | created')
    expect(out).not.toContain('created |')
  })

  it('renders link metadata as link type and ticket key', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'linked',
          field: null,
          oldValue: null,
          newValue: JSON.stringify({ ticketKey: 'PUNT-7', ticketId: 't7', linkType: 'blocks' }),
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).toContain('| linked | none → blocks PUNT-7')
    expect(out).not.toContain('t7')
  })

  it('shows grouped changes together under one timestamp and actor', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity_group',
          id: 'grp_1',
          user: jordan,
          agent: null,
          changes: [
            {
              action: 'moved',
              field: 'status',
              oldValue: column('In Progress'),
              newValue: column('Done'),
            },
            { action: 'resolution_changed', field: 'resolution', oldValue: null, newValue: 'Done' },
          ],
          createdAt: '2026-12-01T11:00:00.000Z',
        },
      ]),
    )
    expect(out).toContain(
      [
        '- 2026-12-01 11:00 UTC | Jordan Mynes | 2 changes',
        '  - moved | status: In Progress → Done',
        '  - resolution changed | resolution: none → Done',
      ].join('\n'),
    )
  })

  it('formats a comment entry with its id and content', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'comment',
          id: 'c1',
          user: jordan,
          agent: null,
          content: 'Looks good\nto me',
          isSystemGenerated: false,
          source: null,
          isEdited: true,
          createdAt: '2026-12-01T12:00:00.000Z',
        },
      ]),
    )
    expect(out).toContain(
      '- 2026-12-01 12:00 UTC | Jordan Mynes | commented (edited) | Looks good to me _(comment c1)_',
    )
  })

  it('names the agent the same way comments do', () => {
    const agent = { id: 'ag1', name: 'Claude' }
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          agent,
          action: 'priority_changed',
          field: 'priority',
          oldValue: 'low',
          newValue: 'high',
          createdAt: '2026-12-01T10:00:00.000Z',
        },
        {
          type: 'activity_group',
          id: 'grp_1',
          user: jordan,
          agent,
          changes: [
            { action: 'updated', field: 'storyPoints', oldValue: '3', newValue: '5' },
            { action: 'type_changed', field: 'type', oldValue: 'task', newValue: 'bug' },
          ],
          createdAt: '2026-12-01T10:05:00.000Z',
        },
        {
          type: 'comment',
          id: 'c1',
          user: jordan,
          agent,
          content: 'Done.',
          isSystemGenerated: true,
          source: 'mcp',
          isEdited: false,
          createdAt: '2026-12-01T10:10:00.000Z',
        },
      ]),
    )
    expect(out).toContain('10:00 UTC | Jordan Mynes via agent Claude | priority changed')
    expect(out).toContain('10:05 UTC | Jordan Mynes via agent Claude | 2 changes')
    expect(out).toContain('10:10 UTC | Jordan Mynes via agent Claude | commented')
  })

  it('names a deleted user, and a deleted assignee, with "(deleted user)"', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: null,
          deletedUser: { id: 'u9', name: 'Jane Doe' },
          action: 'assigned',
          field: 'assignee',
          oldValue: null,
          newValue: { id: 'u8', name: 'Old Hand', deleted: true },
          createdAt: '2026-12-01T10:00:00.000Z',
        },
        {
          type: 'comment',
          id: 'c1',
          user: null,
          deletedUser: { id: 'u9', name: null },
          content: 'Hello',
          isSystemGenerated: false,
          source: null,
          isEdited: false,
          createdAt: '2026-12-01T09:00:00.000Z',
        },
      ]),
    )
    expect(out).toContain('| Jane Doe (deleted user) |')
    expect(out).toContain('Old Hand (deleted user)')
    expect(out).toContain('| Deleted user | commented')
  })

  it('attributes entries without a user to System', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: null,
          action: 'unblocked',
          field: null,
          oldValue: null,
          newValue: null,
          createdAt: '2026-12-01T10:00:00.000Z',
        },
      ]),
    )
    expect(out).toContain('- 2026-12-01 10:00 UTC | System | unblocked')
  })

  it('lists entries oldest first even though the API returns newest first', () => {
    const entry = (id: string, createdAt: string, newValue: string) => ({
      type: 'activity' as const,
      id,
      user: jordan,
      action: 'updated',
      field: 'title',
      oldValue: 'x',
      newValue,
      createdAt,
    })
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        entry('a2', '2026-12-02T09:00:00.000Z', 'second'),
        entry('a1', '2026-12-01T09:00:00.000Z', 'first'),
      ]),
    )
    expect(out.indexOf('first')).toBeLessThan(out.indexOf('second'))
    expect(out).toContain('2 entries, oldest first')
  })

  it('truncates long values and says so', () => {
    const longDescription = 'd'.repeat(500)
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'updated',
          field: 'description',
          oldValue: 'short',
          newValue: longDescription,
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).not.toContain(longDescription)
    expect(out).toContain(`${'d'.repeat(120)}… [truncated, 500 chars]`)
    expect(out).toContain('description: short →')
  })

  it('truncates long comments and points to list_comments', () => {
    const longComment = 'c'.repeat(900)
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'comment',
          id: 'c1',
          user: jordan,
          content: longComment,
          isSystemGenerated: false,
          source: null,
          isEdited: false,
          createdAt: '2026-12-01T12:00:00.000Z',
        },
      ]),
    )
    expect(out).not.toContain(longComment)
    expect(out).toContain(`${'c'.repeat(300)}… [truncated, 900 chars]`)
    expect(out).toContain('use list_comments for full comment text')
  })

  it('does not mention truncation when nothing was truncated', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'updated',
          field: 'title',
          oldValue: 'a',
          newValue: 'b',
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).not.toContain('truncated')
    expect(out).not.toContain('More entries')
  })

  it('says when more entries exist and which cursor fetches them', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      {
        entries: [
          {
            type: 'activity',
            id: 'a1',
            user: jordan,
            action: 'created',
            field: null,
            oldValue: null,
            newValue: null,
            createdAt: '2026-12-01T10:15:00.000Z',
          },
        ],
        hasMore: true,
        nextCursor: '2026-12-01T10:15:00.000Z',
      },
      { limit: 1, type: 'activity' },
    )
    expect(out).toContain('More entries exist (older than those shown).')
    expect(out).toContain(
      'get_ticket_activity with key "PUNT-1", cursor "2026-12-01T10:15:00.000Z", limit 1, type "activity"',
    )
  })

  it('keeps the cursor note on an empty page that still has more', () => {
    const out = formatTicketActivity('PUNT-1', {
      entries: [],
      hasMore: true,
      nextCursor: '2026-12-01T10:15:00.000Z',
    })
    expect(out).toContain('cursor "2026-12-01T10:15:00.000Z"')
  })

  it('never prints user email addresses', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: jordan,
          action: 'assigned',
          field: 'assignee',
          oldValue: jordan,
          newValue: sam,
          createdAt: '2026-12-01T10:15:00.000Z',
        },
        {
          type: 'activity_group',
          id: 'grp_1',
          user: sam,
          changes: [{ action: 'assigned', field: 'assignee', oldValue: sam, newValue: jordan }],
          createdAt: '2026-12-01T10:16:00.000Z',
        },
        {
          type: 'activity',
          id: 'a2',
          user: jordan,
          action: 'assigned',
          field: 'assignee',
          oldValue: null,
          newValue: JSON.stringify({ id: 'u2', name: 'Sam Rivers', email: 'sam@example.com' }),
          createdAt: '2026-12-01T10:17:00.000Z',
        },
        {
          type: 'comment',
          id: 'c1',
          user: sam,
          content: 'hello',
          isSystemGenerated: false,
          source: null,
          isEdited: false,
          createdAt: '2026-12-01T10:18:00.000Z',
        },
      ]),
    )
    expect(out).not.toContain('@example.com')
    expect(out).toContain('Sam Rivers')
  })

  it('escapes markdown in user-controlled text', () => {
    const out = formatTicketActivity(
      'PUNT-1',
      page([
        {
          type: 'activity',
          id: 'a1',
          user: { ...jordan, name: 'J_M' },
          action: 'updated',
          field: 'title',
          oldValue: 'a*b',
          newValue: 'c|d',
          createdAt: '2026-12-01T10:15:00.000Z',
        },
      ]),
    )
    expect(out).toContain('J\\_M | updated | title: a\\*b → c\\|d')
  })
})
