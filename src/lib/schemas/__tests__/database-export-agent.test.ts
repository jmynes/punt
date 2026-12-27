import { describe, expect, it } from 'vitest'
import { CommentSchema, TicketActivitySchema } from '../database-export'

const comment = {
  id: 'c1',
  content: '**MCP Context:** x',
  createdAt: '2026-12-27T04:21:00.000Z',
  updatedAt: '2026-12-27T04:21:00.000Z',
  ticketId: 't1',
  authorId: 'u1',
}

const activity = {
  id: 'a1',
  ticketId: 't1',
  userId: 'u1',
  action: 'updated',
  field: 'description',
  oldValue: 'a',
  newValue: 'b',
  groupId: null,
  createdAt: '2026-12-27T05:44:00.000Z',
}

describe('backup schemas: agent attribution', () => {
  it('round-trips the agent and system-comment fields on comments', () => {
    const parsed = CommentSchema.parse({
      ...comment,
      isSystemGenerated: true,
      source: 'mcp',
      agentId: 'agent-1',
      agentName: 'Claude',
    })
    expect(parsed).toMatchObject({
      isSystemGenerated: true,
      source: 'mcp',
      agentId: 'agent-1',
      agentName: 'Claude',
    })
  })

  it('round-trips the agent on activities', () => {
    const parsed = TicketActivitySchema.parse({
      ...activity,
      agentId: 'agent-1',
      agentName: 'Claude',
    })
    expect(parsed).toMatchObject({ agentId: 'agent-1', agentName: 'Claude' })
  })

  it('still accepts backups written before these fields existed', () => {
    expect(CommentSchema.safeParse(comment).success).toBe(true)
    expect(TicketActivitySchema.safeParse(activity).success).toBe(true)
  })
})
