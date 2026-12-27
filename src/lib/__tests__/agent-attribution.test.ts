import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@/lib/db'
import { loadLiveAgentNames, toAgentSummary } from '../agent-attribution'

vi.mock('@/lib/db', () => ({ db: { agent: { findMany: vi.fn() } } }))

const mFindMany = vi.mocked(db.agent.findMany)

beforeEach(() => {
  vi.clearAllMocks()
})

describe('toAgentSummary', () => {
  it('returns null when no agent was involved', () => {
    expect(toAgentSummary({ agentId: null, agentName: null })).toBeNull()
  })

  it('uses the snapshot name when the agent no longer exists', () => {
    expect(toAgentSummary({ agentId: 'a1', agentName: 'Claude' }, new Map())).toEqual({
      id: 'a1',
      name: 'Claude',
    })
  })

  it('prefers the live name when the agent was renamed', () => {
    const live = new Map([['a1', 'Renamed']])
    expect(toAgentSummary({ agentId: 'a1', agentName: 'Claude' }, live)).toEqual({
      id: 'a1',
      name: 'Renamed',
    })
  })

  it('falls back to a generic name when only the id was recorded', () => {
    expect(toAgentSummary({ agentId: 'a1', agentName: null })).toEqual({ id: 'a1', name: 'Agent' })
  })

  it('keeps a name-only attribution', () => {
    expect(toAgentSummary({ agentId: null, agentName: 'Claude' })).toEqual({
      id: null,
      name: 'Claude',
    })
  })
})

describe('loadLiveAgentNames', () => {
  it('does not query when no row has an agent', async () => {
    const names = await loadLiveAgentNames([{ agentId: null }, { agentId: null }])
    expect(names.size).toBe(0)
    expect(mFindMany).not.toHaveBeenCalled()
  })

  it('looks up each distinct agent once', async () => {
    mFindMany.mockResolvedValue([{ id: 'a1', name: 'Claude' }] as never)
    const names = await loadLiveAgentNames([
      { agentId: 'a1' },
      { agentId: 'a1' },
      { agentId: 'a2' },
    ])
    expect(mFindMany.mock.calls[0]?.[0]?.where).toEqual({ id: { in: ['a1', 'a2'] } })
    expect(names.get('a1')).toBe('Claude')
    expect(names.has('a2')).toBe(false)
  })
})
