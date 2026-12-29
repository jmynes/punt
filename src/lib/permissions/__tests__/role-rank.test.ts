import { describe, expect, it } from 'vitest'
import { assignableRoles, canAssignRolePosition } from '../role-rank'

const ROLES = [
  { name: 'Owner', position: 0 },
  { name: 'Admin', position: 1 },
  { name: 'Lead', position: 2 },
  { name: 'Member', position: 3 },
]
const names = (roles: Array<{ name: string }>) => roles.map((role) => role.name)

describe('canAssignRolePosition', () => {
  it('allows only roles that rank strictly below the assigner', () => {
    const admin = { isSystemAdmin: false, rolePosition: 1 }

    expect(canAssignRolePosition(admin, 0)).toBe(false)
    expect(canAssignRolePosition(admin, 1)).toBe(false)
    expect(canAssignRolePosition(admin, 2)).toBe(true)
  })

  it('lets the top role hand out the top role: an Owner can make an Owner', () => {
    expect(canAssignRolePosition({ isSystemAdmin: false, rolePosition: 0 }, 0)).toBe(true)
  })

  it('lets no other role hand out its own rank', () => {
    for (const rolePosition of [1, 2, 3]) {
      expect(canAssignRolePosition({ isSystemAdmin: false, rolePosition }, rolePosition)).toBe(
        false,
      )
    }
  })

  it('allows a system admin any role, member or not', () => {
    expect(canAssignRolePosition({ isSystemAdmin: true, rolePosition: null }, 0)).toBe(true)
    expect(canAssignRolePosition({ isSystemAdmin: true, rolePosition: 3 }, 0)).toBe(true)
  })

  it('allows someone who is not a member nothing', () => {
    expect(canAssignRolePosition({ isSystemAdmin: false, rolePosition: null }, 3)).toBe(false)
  })
})

describe('assignableRoles', () => {
  it.each([
    [0, ['Owner', 'Admin', 'Lead', 'Member']],
    [1, ['Lead', 'Member']],
    [2, ['Member']],
    [3, []],
  ])('keeps the roles position %i may assign, in order', (rolePosition, expected) => {
    expect(names(assignableRoles(ROLES, { isSystemAdmin: false, rolePosition }))).toEqual(expected)
  })

  it('keeps every role for a system admin', () => {
    expect(names(assignableRoles(ROLES, { isSystemAdmin: true, rolePosition: null }))).toEqual(
      names(ROLES),
    )
  })
})
