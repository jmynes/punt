/**
 * Which label, column, sprint or role a name given to an MCP tool means
 * (PUNT-435, PUNT-436): mcp/src/resolve-name.ts.
 */

import { describe, expect, it } from 'vitest'
import {
  itemsNamed,
  matchByName,
  resolveColumn,
  resolveLabel,
  resolveSprint,
} from '../../../mcp/src/resolve-name'

const ux = { id: 'l-ux', name: 'ux' }
const uiUx = { id: 'l-ui-ux', name: 'UI/UX' }
const backend = { id: 'l-backend', name: 'Backend' }

const sprint = (number: number, name = `Sprint ${number}`, status = 'planning') => ({
  id: `s-${number}`,
  name,
  number,
  status,
})

describe('matchByName', () => {
  it('takes the exact name over a longer one, in any list order and case', () => {
    for (const list of [
      [uiUx, ux, backend],
      [ux, uiUx, backend],
    ]) {
      expect(matchByName(list, 'ux')).toEqual({ kind: 'found', item: ux })
      expect(matchByName(list, 'UX')).toEqual({ kind: 'found', item: ux })
      expect(matchByName(list, 'ui/ux')).toEqual({ kind: 'found', item: uiUx })
    }
  })

  it('finds the one item a partial name fits, in any case', () => {
    expect(matchByName([ux, uiUx, backend], 'back')).toEqual({ kind: 'found', item: backend })
    expect(matchByName([uiUx, backend], 'END')).toEqual({ kind: 'found', item: backend })
  })

  it('does not choose between several items a partial name fits', () => {
    expect(matchByName([ux, uiUx, backend], 'u')).toEqual({
      kind: 'ambiguous',
      candidates: [ux, uiUx],
    })
  })

  it('tells names that differ only in case apart by how the name is written', () => {
    const upper = { id: 'l-upper', name: 'UX' }
    expect(matchByName([ux, upper], 'UX')).toEqual({ kind: 'found', item: upper })
    expect(matchByName([upper, ux], 'ux')).toEqual({ kind: 'found', item: ux })
    expect(matchByName([upper, ux], 'Ux')).toEqual({ kind: 'ambiguous', candidates: [upper, ux] })
  })

  it('does not choose between two items with the very same name', () => {
    const twins = [
      { id: 'a', name: 'Done' },
      { id: 'b', name: 'Done' },
    ]
    expect(matchByName(twins, 'Done')).toEqual({ kind: 'ambiguous', candidates: twins })
  })

  it('ignores spaces around the name', () => {
    expect(matchByName([uiUx, ux], ' ux ')).toEqual({ kind: 'found', item: ux })
  })

  it('matches nothing for an empty name, an unknown name or an empty list', () => {
    // One item only: as a part of its name, '' would be an unambiguous match
    expect(matchByName([ux], '')).toEqual({ kind: 'none' })
    expect(matchByName([ux], '   ')).toEqual({ kind: 'none' })
    expect(matchByName([ux, backend], 'frontend')).toEqual({ kind: 'none' })
    expect(matchByName([], 'ux')).toEqual({ kind: 'none' })
  })
})

describe('itemsNamed (filters)', () => {
  const sprints = [sprint(10), sprint(1), sprint(11)]

  it('is the item of that name alone when there is one, otherwise every partial match', () => {
    expect(itemsNamed(sprints, 'sprint 1')).toEqual([sprints[1]])
    expect(itemsNamed(sprints, 'sprint')).toEqual(sprints)
    expect(itemsNamed(sprints, ' ')).toEqual([])
  })
})

describe('the errors', () => {
  it('names the labels that match', () => {
    expect(resolveLabel([ux, uiUx, backend], 'u').error).toBe(
      'Multiple labels match "u": ux, UI/UX. Nothing was changed. Use the exact name.',
    )
    expect(resolveLabel([ux], 'nope').error).toBe('Label not found: nope')
    expect(resolveLabel(undefined, 'ux').error).toBe('Label not found: ux')
  })

  it('tells sprints apart by number and status', () => {
    const { error } = resolveSprint([sprint(10), sprint(11, 'Sprint 11', 'active')], 'Sprint 1')
    expect(error).toContain('Sprint 10 (#10, planning), Sprint 11 (#11, active)')
  })

  it('says what to do about two columns of the same name', () => {
    const { error } = resolveColumn(
      [
        { name: 'Done', order: 2 },
        { name: 'Done', order: 3 },
      ],
      'done',
    )
    expect(error).toContain('Done (position 3), Done (position 4)')
    expect(error).toContain('rename one')
  })

  it('counts the candidates it does not list', () => {
    const many = Array.from({ length: 25 }, (_, index) => ({ name: `area-${index}` }))
    expect(resolveLabel(many, 'area').error).toContain('and 5 more')
  })
})

describe('resolveSprint by number', () => {
  const twins = [sprint(4, 'Hardening'), sprint(5, 'Hardening')]

  it('finds the sprint with that number, which tells sprints of one name apart', () => {
    expect(resolveSprint(twins, 'Hardening').error).toContain('"#5"')
    expect(resolveSprint(twins, '#5').item).toBe(twins[1])
    expect(resolveSprint(twins, '#6').error).toBe('Sprint not found: #6')
  })

  it('never takes the number as a part of a name, and a sprint called "#5" comes first', () => {
    expect(resolveSprint([sprint(7, 'Fix #51')], '#5').error).toBe('Sprint not found: #5')
    const named = sprint(8, '#5')
    expect(resolveSprint([...twins, named], '#5').item).toBe(named)
  })
})
