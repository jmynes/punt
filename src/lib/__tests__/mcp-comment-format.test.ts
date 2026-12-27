import { describe, expect, it } from 'vitest'
import { formatCommentAuthor } from '../../../mcp/src/utils'

const base = { author: { name: 'Jordan Mynes' }, isSystemGenerated: false, source: null }

describe('MCP formatCommentAuthor', () => {
  it('shows only the author for a comment written by hand', () => {
    expect(formatCommentAuthor({ ...base, agent: null })).toBe('Jordan Mynes')
  })

  it('names the agent when the comment was written through an agent key', () => {
    expect(
      formatCommentAuthor({
        ...base,
        isSystemGenerated: true,
        source: 'mcp',
        agent: { id: 'a1', name: 'Claude' },
      }),
    ).toBe('Jordan Mynes via agent Claude')
  })

  it('keeps the source tag for system comments recorded without an agent', () => {
    expect(formatCommentAuthor({ ...base, isSystemGenerated: true, source: 'mcp' })).toBe(
      'Jordan Mynes _(mcp)_',
    )
  })

  it('escapes markdown in names', () => {
    expect(formatCommentAuthor({ ...base, agent: { id: null, name: "jordan's_agent #1" } })).toBe(
      "Jordan Mynes via agent jordan's\\_agent #1",
    )
  })
})
