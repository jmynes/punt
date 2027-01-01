import { describe, expect, it } from 'vitest'
import {
  assignableRoles,
  canAssignRolePosition,
  canGrantPermission,
  canManageRolePosition,
  canReorderRoles,
  ungrantablePermissions,
} from '../role-rank'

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

describe('members.admin is bounded by rank and by what its holder may do', () => {
  const lead = {
    isSystemAdmin: false,
    rolePosition: 2,
    permissions: ['members.admin', 'tickets.create'],
  }
  const owner = { isSystemAdmin: false, rolePosition: 0, permissions: ['members.admin'] }
  const systemAdmin = { isSystemAdmin: true, rolePosition: null, permissions: [] }

  it('manages only roles below its holder; an Owner also the Owner role', () => {
    expect([0, 1, 2, 3].map((position) => canManageRolePosition(lead, position))).toEqual([
      false,
      false,
      false,
      true,
    ])
    expect(canManageRolePosition(owner, 0)).toBe(true)
    expect(canManageRolePosition(systemAdmin, 0)).toBe(true)
  })

  it('gives only permissions its holder has', () => {
    expect(canGrantPermission(lead, 'tickets.create')).toBe(true)
    expect(canGrantPermission(lead, 'project.delete')).toBe(false)
    expect(canGrantPermission(systemAdmin, 'project.delete')).toBe(true)
  })

  it('names the permissions a change adds that the holder lacks', () => {
    expect(
      ungrantablePermissions(lead, ['labels.manage'], ['tickets.create', 'project.delete']),
    ).toEqual(['project.delete'])
  })

  it('does not object to what was there before, nor to taking away', () => {
    expect(ungrantablePermissions(lead, ['project.delete', 'labels.manage'], [])).toEqual([])
    expect(
      ungrantablePermissions(lead, ['project.delete'], ['project.delete', 'tickets.create']),
    ).toEqual([])
    expect(ungrantablePermissions(systemAdmin, [], ['project.delete'])).toEqual([])
  })

  describe('reordering', () => {
    const roles = [
      { id: 'owner', position: 0 },
      { id: 'admin', position: 1 },
      { id: 'lead', position: 2 },
      { id: 'member', position: 3 },
      { id: 'guest', position: 4 },
    ]

    it('moves roles among the places below the holder', () => {
      expect(canReorderRoles(lead, roles, ['owner', 'admin', 'lead', 'guest', 'member'])).toBe(true)
    })

    it("moves nothing to, from or past the holder's own rank", () => {
      expect(canReorderRoles(lead, roles, ['owner', 'admin', 'member', 'lead', 'guest'])).toBe(
        false,
      )
      expect(canReorderRoles(lead, roles, ['guest', 'owner', 'admin', 'lead', 'member'])).toBe(
        false,
      )
      expect(canReorderRoles(lead, roles, ['admin', 'owner', 'lead', 'member', 'guest'])).toBe(
        false,
      )
    })

    it('refuses a list that puts a lower role first by leaving the others out', () => {
      expect(canReorderRoles(lead, roles, ['guest'])).toBe(false)
      expect(canReorderRoles(lead, roles, ['unknown'])).toBe(false)
    })

    it('lets an Owner and a system admin order every role', () => {
      const reversed = ['guest', 'member', 'lead', 'admin', 'owner']
      expect(canReorderRoles(owner, roles, reversed)).toBe(true)
      expect(canReorderRoles(systemAdmin, roles, reversed)).toBe(true)
    })
  })
})
