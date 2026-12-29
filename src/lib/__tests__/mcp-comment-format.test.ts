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

  it('names a deleted author with "(deleted user)"', () => {
    expect(
      formatCommentAuthor({ ...base, author: null, deletedAuthor: { name: 'Jane Doe' } }),
    ).toBe('Jane Doe (deleted user)')
  })

  it('says only "Deleted user" once the record of the account was erased', () => {
    expect(formatCommentAuthor({ ...base, author: null, deletedAuthor: { name: null } })).toBe(
      'Deleted user',
    )
  })

  it('keeps the agent of a deleted author', () => {
    expect(
      formatCommentAuthor({
        ...base,
        author: null,
        deletedAuthor: { name: 'Jane Doe' },
        agent: { id: null, name: 'helper' },
      }),
    ).toBe('Jane Doe (deleted user) via agent helper')
  })

  it('falls back to System for a comment without anybody', () => {
    expect(formatCommentAuthor({ ...base, author: null })).toBe('System')
  })
})
