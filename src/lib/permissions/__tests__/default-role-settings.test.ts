import { describe, expect, it } from 'vitest'
import {
  findRenamedOwnerRole,
  getDefaultRoleSettings,
  matchDefaultRoles,
  parseDefaultRoleSettings,
} from '../default-role-settings'
import { ROLE_PRESETS } from '../presets'

const role = (
  name: string,
  position: number,
  over: { isDefault?: boolean; permissions?: readonly string[] } = {},
) => ({ id: `id-${name}`, name, position, isDefault: true, permissions: [], ...over })

/** The names the built-in roles were found under. */
const matches = (
  roles: Array<ReturnType<typeof role>>,
  defaults = getDefaultRoleSettings(),
): Record<string, string> =>
  Object.fromEntries([...matchDefaultRoles(roles, defaults)].map(([k, r]) => [k, r.name]))

describe('parseDefaultRoleSettings', () => {
  it('is the presets for nothing, and for anything unreadable', () => {
    const presets = { defaults: getDefaultRoleSettings(), customRoles: [] }
    for (const value of [null, undefined, 'not json', '[]', 5, [], { Admin: 'x' }]) {
      expect(parseDefaultRoleSettings(value)).toEqual(presets)
    }
  })

  it('reads the formats of earlier versions', () => {
    const asList = parseDefaultRoleSettings(JSON.stringify({ Member: ['labels.manage', 'bogus'] }))
    expect(asList.defaults.Member).toMatchObject({ name: 'Member', permissions: ['labels.manage'] })
  })

  it('always has an Owner first, with its name and every permission', () => {
    const { defaults } = parseDefaultRoleSettings({
      Owner: { name: 'Captain', permissions: [], position: 7, color: '#abcdef' },
    })
    expect(defaults.Owner).toMatchObject({
      name: 'Owner',
      permissions: [...ROLE_PRESETS.Owner],
      position: 0,
      color: '#abcdef',
    })
  })

  it('gives every role a name and a place of its own, and drops none', () => {
    const { defaults, customRoles } = parseDefaultRoleSettings({
      Admin: { name: 'Member', position: 5 },
      Member: { name: 'Member', position: 1 },
      _customRoles: [
        { id: 'a', name: ' OWNER ', position: 1 },
        { id: 'b', name: 'Member', position: 0 },
      ],
    })
    const all = [...Object.values(defaults), ...customRoles]
    expect(all.map((r) => r.name)).toEqual([
      'Owner',
      'Member',
      'Member (2)',
      'Custom role',
      'Member (3)',
    ])
    expect(all.map((r) => r.position).sort()).toEqual([0, 1, 2, 3, 4])
  })
})

describe('matchDefaultRoles', () => {
  it('goes by name, whatever the order', () => {
    expect(matches([role('Owner', 2), role('Member', 1), role('Admin', 0)])).toEqual({
      Owner: 'Owner',
      Admin: 'Admin',
      Member: 'Member',
    })
  })

  it('knows a role by its configured name too', () => {
    const defaults = getDefaultRoleSettings()
    defaults.Member.name = 'Crew'
    expect(matches([role('Owner', 0), role('Crew', 1), role('Admin', 2)], defaults)).toEqual({
      Owner: 'Owner',
      Admin: 'Admin',
      Member: 'Crew',
    })
  })

  it('gives renamed roles the places that are left', () => {
    expect(matches([role('Owner', 0), role('Chief', 1), role('Crew', 2)])).toEqual({
      Owner: 'Owner',
      Admin: 'Chief',
      Member: 'Crew',
    })
    expect(matches([role('Captain', 0), role('Admin', 1), role('Member', 2)])).toEqual({
      Owner: 'Captain',
      Admin: 'Admin',
      Member: 'Member',
    })
  })

  it('takes the role called Owner, also when it is not marked as built-in', () => {
    const roles = [role('Chief', 0), role('Owner', 1, { isDefault: false }), role('Member', 2)]
    expect(matches(roles)).toEqual({ Owner: 'Owner', Admin: 'Chief', Member: 'Member' })
  })

  it('makes no role the Owner role by a guess, and ignores custom roles', () => {
    expect(matches([role('Crew', 0), role('Member', 1)])).toEqual({
      Admin: 'Crew',
      Member: 'Member',
    })
    expect(matches([role('Lead', 0, { isDefault: false })])).toEqual({})
  })
})

describe('findRenamedOwnerRole', () => {
  const all = { permissions: ROLE_PRESETS.Owner }

  it('is the highest built-in role that may do what only an Owner may', () => {
    const captain = role('Captain', 1, all)
    expect(findRenamedOwnerRole([role('Chief', 0), captain, role('Member', 2)])).toBe(captain)
  })

  it.each([
    ['there is an Owner', [role('Owner', 0, all), role('Captain', 1, all)]],
    ['it is a custom role', [role('Captain', 0, { ...all, isDefault: false })]],
    ['it is the Admin role', [role('Admin', 0, all), role('Member', 1)]],
    ['it has fewer permissions', [role('Captain', 0, { permissions: ROLE_PRESETS.Admin })]],
  ])('is none when %s', (_name, roles) => {
    expect(findRenamedOwnerRole(roles)).toBeNull()
  })
})
