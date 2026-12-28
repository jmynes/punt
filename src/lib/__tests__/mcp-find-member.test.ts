import { describe, expect, it } from 'vitest'
import type { MemberData } from '../../../mcp/src/api-client'
import { findMember } from '../../../mcp/src/tools/members'

/** Members as the API sends them to a key that is not a system admin's: no email addresses. */
const member = (id: string, username: string, name: string, email?: string): MemberData => ({
  id: `m-${id}`,
  userId: id,
  user: { id, username, name, ...(email ? { email } : {}) },
  role: { id: 'r', name: 'Member' },
})

const ada = member('1', 'ada', 'Ada Lovelace')
const adam = member('2', 'adam', 'Adam Smith')
const grace = member('3', 'ghopper', 'Grace Hopper', 'grace@example.com')
const members = [ada, adam, grace]

describe('MCP findMember', () => {
  it.each([
    ['username', 'ada', ada],
    ['username in another case', 'ADA', ada],
    ['full name', 'adam smith', adam],
    ['first name', 'Grace', grace],
    ['last name', 'lovelace', ada],
    ['email address, when the server sent one', 'grace@example.com', grace],
  ])('finds a member by %s', (_name, identifier, expected) => {
    expect(findMember(members, identifier).member).toBe(expected)
  })

  it('prefers an exact match over a substring match', () => {
    // "ada" is also the start of "adam"
    expect(findMember(members, 'ada').member).toBe(ada)
  })

  it('falls back to a substring when nothing matches exactly', () => {
    expect(findMember(members, 'hopp').member).toBe(grace)
  })

  it('asks which one when several match, without email addresses', () => {
    const { member: found, error } = findMember(members, 'ad')

    expect(found).toBeUndefined()
    expect(error).toContain('Ada Lovelace')
    expect(error).toContain('Adam Smith')
    expect(error).not.toContain('@')
  })

  it('finds nobody outside the list it was given', () => {
    expect(findMember(members, 'nobody').error).toMatch(/No member of the project/)
    expect(findMember([ada], 'grace@example.com').member).toBeUndefined()
  })
})
