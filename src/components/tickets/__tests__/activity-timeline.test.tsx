import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { TimelineEntry } from '@/hooks/queries/use-activity'
import { ActivityTimeline } from '../activity-timeline'

const user = {
  id: 'u1',
  username: 'jordan',
  name: 'Jordan Mynes',
  email: 'jordan@example.com',
  avatar: null,
  avatarColor: null,
}
const agent = { id: 'a1', name: 'Claude' }

let entries: TimelineEntry[] = []

vi.mock('@/hooks/queries/use-activity', () => ({
  useTicketActivity: () => ({
    data: { pages: [{ entries }] },
    fetchNextPage: vi.fn(),
    hasNextPage: false,
    isFetchingNextPage: false,
    isLoading: false,
  }),
}))
// Nobody here is an administrator: no record of a deleted account is known
vi.mock('@/hooks/queries/use-deleted-users', () => ({ useDeletedUserRecord: () => undefined }))
vi.mock('@/components/tickets/markdown-viewer', () => ({
  MarkdownViewer: ({ markdown }: { markdown: string }) => <div>{markdown}</div>,
}))

function renderTimeline(list: TimelineEntry[], agentAttribution?: { name: string }) {
  entries = list
  return render(
    <ActivityTimeline projectId="PUNT" ticketId="t1" agentAttribution={agentAttribution} />,
  )
}

const row = (text: string | RegExp) => screen.getByText(text).closest('.group') as HTMLElement

describe('ActivityTimeline: agent attribution', () => {
  it('shows the agent on a field change it made and not on a manual one', () => {
    renderTimeline([
      {
        type: 'activity',
        id: '1',
        user,
        agent,
        action: 'updated',
        field: 'description',
        oldValue: 'a',
        newValue: 'b',
        createdAt: '2026-12-27T05:44:00.000Z',
      },
      {
        type: 'activity',
        id: '2',
        user,
        agent: null,
        action: 'updated',
        field: 'storyPoints',
        oldValue: null,
        newValue: '1',
        createdAt: '2026-12-27T07:13:00.000Z',
      },
    ])

    expect(screen.getAllByText(/via Claude/)).toHaveLength(1)
    expect(within(row(/via Claude/)).getByText('Jordan Mynes')).toBeInTheDocument()
  })

  it('shows the agent on a grouped change', () => {
    renderTimeline([
      {
        type: 'activity_group',
        id: 'g1',
        user,
        agent,
        changes: [
          { action: 'updated', field: 'title', oldValue: 'a', newValue: 'b' },
          { action: 'priority_changed', field: 'priority', oldValue: 'low', newValue: 'high' },
        ],
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByText(/via Claude/)).toBeInTheDocument()
  })

  it('names the agent on its comment instead of the transport', () => {
    renderTimeline([
      {
        type: 'comment',
        id: 'c1',
        user,
        agent,
        content: 'context',
        isSystemGenerated: true,
        source: 'mcp',
        isEdited: false,
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByText(/via Claude/)).toBeInTheDocument()
    expect(screen.queryByText('mcp')).not.toBeInTheDocument()
  })

  it('keeps the source label on system comments recorded without an agent', () => {
    renderTimeline([
      {
        type: 'comment',
        id: 'c1',
        user,
        agent: null,
        content: 'context',
        isSystemGenerated: true,
        source: 'mcp',
        isEdited: false,
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByText('mcp')).toBeInTheDocument()
    expect(screen.queryByText(/via/)).not.toBeInTheDocument()
  })

  it('falls back to the ticket-level agent for a created entry recorded without one', () => {
    renderTimeline(
      [
        {
          type: 'activity',
          id: '1',
          user,
          agent: null,
          action: 'created',
          field: null,
          oldValue: null,
          newValue: null,
          createdAt: '2026-12-27T04:21:00.000Z',
        },
      ],
      { name: 'Claude' },
    )

    expect(screen.getByText(/via Claude/)).toBeInTheDocument()
  })
})

describe('ActivityTimeline: action descriptions', () => {
  const act = (
    id: string,
    action: string,
    field: string | null,
    oldValue: string | null,
    newValue: string | null,
  ): TimelineEntry => ({
    type: 'activity',
    id,
    user,
    agent: null,
    action,
    field,
    oldValue,
    newValue,
    createdAt: '2026-12-27T05:44:00.000Z',
  })
  const col = (name: string) => JSON.stringify({ name, icon: null, color: null })
  const link = JSON.stringify({ ticketKey: 'PUNT-9', ticketId: 't9', linkType: 'blocks' })

  it.each([
    ['created', null, null, null, 'created this ticket'],
    ['assigned', 'assignee', 'u2', null, 'removed the assignee'],
    ['sprint_changed', 'sprint', 'Sprint 4', null, 'removed from sprint'],
    ['labeled', 'labels', null, 'bug', 'changed labels'],
    ['resolution_changed', 'resolution', 'Done', null, 'cleared resolution'],
    ['parent_changed', 'parentId', 'p1', null, 'removed parent ticket'],
    ['parent_changed', 'parentId', null, 'p1', 'set parent ticket'],
    ['updated', 'description', 'a', 'b', 'updated the description'],
    ['deleted', null, null, null, 'deleted this ticket'],
    ['linked', 'link', null, null, 'linked a ticket'],
    ['unlinked', 'link', null, null, 'removed a link'],
    ['blocker_resolved', 'blocker', null, null, 'a blocker was resolved'],
    ['blocker_reopened', 'blocker', null, null, 'a blocker was reopened'],
    ['blocker_deleted', 'blocker', null, null, 'a blocker was deleted'],
    ['unblocked', 'blocker', null, null, 'ticket is no longer blocked'],
    ['something_new', null, null, null, 'something_new'],
  ])('describes %s (%s: %s -> %s)', (action, field, oldValue, newValue, text) => {
    renderTimeline([act('1', action, field, oldValue, newValue)])
    expect(screen.getByText(text)).toBeInTheDocument()
  })

  it('names the column a ticket moved to and from', () => {
    renderTimeline([act('1', 'moved', 'status', col('To Do'), col('In Progress'))])
    expect(screen.getByText('In Progress')).toBeInTheDocument()
    expect(screen.getByText('To Do')).toBeInTheDocument()
  })

  it('names the sprint, priority and type a ticket changed to', () => {
    renderTimeline([
      act('1', 'sprint_changed', 'sprint', null, 'Sprint 5'),
      act('2', 'priority_changed', 'priority', 'low', 'high'),
      act('3', 'type_changed', 'type', 'task', 'bug'),
      act('4', 'resolution_changed', 'resolution', null, 'Done'),
    ])
    expect(screen.getByText('Sprint 5')).toBeInTheDocument()
    expect(screen.getByText(/high/i)).toBeInTheDocument()
    expect(screen.getByText(/bug/i)).toBeInTheDocument()
  })

  it('names the linked ticket for link and blocker entries', () => {
    renderTimeline([
      act('1', 'linked', 'link', null, link),
      act('2', 'unlinked', 'link', link, null),
      act('3', 'blocker_resolved', 'blocker', null, link),
      act('4', 'blocker_reopened', 'blocker', null, link),
      act('5', 'blocker_deleted', 'blocker', link, null),
    ])
    expect(screen.getAllByText('PUNT-9')).toHaveLength(5)
  })

  it('describes setting, changing and clearing a plain field', () => {
    renderTimeline([
      act('1', 'updated', 'storyPoints', null, '3'),
      act('2', 'updated', 'title', 'Old title', 'New title'),
      act('3', 'updated', 'dueDate', '2026-12-27', null),
    ])
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('New title')).toBeInTheDocument()
    expect(screen.getByText(/cleared/)).toBeInTheDocument()
  })

  it('summarises a move into a done column with a resolution as resolved', () => {
    renderTimeline([
      {
        type: 'activity_group',
        id: 'g1',
        user,
        agent: null,
        changes: [
          { action: 'moved', field: 'status', oldValue: col('To Do'), newValue: col('Done') },
          { action: 'resolution_changed', field: 'resolution', oldValue: null, newValue: 'Done' },
        ],
        createdAt: '2026-12-27T07:13:00.000Z',
      },
    ])
    expect(screen.getByText(/resolved as|marked as done/)).toBeInTheDocument()
  })

  it('shows System when no user is recorded, and an empty state with no entries', () => {
    const { unmount } = renderTimeline([{ ...act('1', 'created', null, null, null), user: null }])
    expect(screen.getByText('System')).toBeInTheDocument()
    unmount()
    renderTimeline([])
    expect(screen.getByText('No activity recorded yet.')).toBeInTheDocument()
  })
})

describe('ActivityTimeline: deleted users', () => {
  const jane = { id: 'u9', name: 'Jane Doe' }

  it('names who made a change after their account was deleted, marked as deleted, not "System"', () => {
    renderTimeline([
      {
        type: 'activity',
        id: '1',
        user: null,
        deletedUser: jane,
        action: 'updated',
        field: 'description',
        oldValue: 'a',
        newValue: 'b',
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    const name = screen.getByRole('button', { name: 'Jane Doe, deleted user' })
    expect(name).toHaveClass('italic', 'decoration-dotted')
    expect(screen.queryByText('System')).toBeNull()
    expect(document.querySelector('svg.lucide-user-x')).not.toBeNull()
  })

  it('does the same for a comment and a grouped change', () => {
    renderTimeline([
      {
        type: 'comment',
        id: 'c1',
        user: null,
        deletedUser: jane,
        content: 'What Jane wrote',
        isSystemGenerated: false,
        source: null,
        isEdited: false,
        createdAt: '2026-12-27T05:45:00.000Z',
      },
      {
        type: 'activity_group',
        id: 'g1',
        user: null,
        deletedUser: jane,
        changes: [
          { action: 'updated', field: 'title', oldValue: 'a', newValue: 'b' },
          { action: 'updated', field: 'environment', oldValue: 'c', newValue: 'd' },
        ],
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getAllByRole('button', { name: 'Jane Doe, deleted user' })).toHaveLength(2)
    expect(screen.queryByText('Unknown')).toBeNull()
    expect(screen.getByText('What Jane wrote')).toBeInTheDocument()
  })

  it('says "Deleted user" once the record of the account was erased', () => {
    renderTimeline([
      {
        type: 'activity',
        id: '1',
        user: null,
        deletedUser: { id: 'u9', name: null },
        action: 'updated',
        field: 'description',
        oldValue: 'a',
        newValue: 'b',
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByRole('button', { name: 'Deleted user' })).toHaveTextContent('Deleted user')
  })

  it('keeps "System" for an entry nobody made', () => {
    renderTimeline([
      {
        type: 'activity',
        id: '1',
        user: null,
        deletedUser: null,
        action: 'updated',
        field: 'description',
        oldValue: 'a',
        newValue: 'b',
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByText('System')).toBeInTheDocument()
  })

  it('names an assignee whose account was deleted since', () => {
    renderTimeline([
      {
        type: 'activity',
        id: '1',
        user,
        action: 'assigned',
        field: 'assignee',
        oldValue: null,
        newValue: { id: 'u9', name: 'Jane Doe', deleted: true },
        createdAt: '2026-12-27T05:44:00.000Z',
      },
    ])

    expect(screen.getByRole('button', { name: 'Jane Doe, deleted user' })).toBeInTheDocument()
  })
})
