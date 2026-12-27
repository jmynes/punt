import { describe, expect, it } from 'vitest'
import { findLabelByName } from '../../../mcp/src/label-match'

const ux = { id: 'l-ux', name: 'ux' }
const uiUx = { id: 'l-ui-ux', name: 'UI/UX' }
const backend = { id: 'l-backend', name: 'Backend' }

describe('MCP findLabelByName', () => {
  it('prefers the exact match when a substring match comes first in the list', () => {
    expect(findLabelByName([uiUx, ux, backend], 'ux')).toBe(ux)
  })

  it('prefers the exact match when it comes first in the list', () => {
    expect(findLabelByName([ux, uiUx, backend], 'ux')).toBe(ux)
  })

  it('matches the longer label exactly when its full name is given', () => {
    expect(findLabelByName([ux, uiUx], 'UI/UX')).toBe(uiUx)
    expect(findLabelByName([uiUx, ux], 'UI/UX')).toBe(uiUx)
  })

  it('matches exactly regardless of case', () => {
    expect(findLabelByName([uiUx, ux], 'UX')).toBe(ux)
    expect(findLabelByName([ux, uiUx], 'ui/ux')).toBe(uiUx)
    expect(findLabelByName([backend], 'BACKEND')).toBe(backend)
  })

  it('falls back to a substring match when there is no exact match', () => {
    expect(findLabelByName([ux, uiUx, backend], 'back')).toBe(backend)
    expect(findLabelByName([uiUx, backend], 'ux')).toBe(uiUx)
  })

  it('falls back to a case-insensitive substring match', () => {
    expect(findLabelByName([uiUx, backend], 'END')).toBe(backend)
  })

  it('returns the first substring match in list order when there is no exact match', () => {
    expect(findLabelByName([uiUx, ux], 'u')).toBe(uiUx)
    expect(findLabelByName([ux, uiUx], 'u')).toBe(ux)
  })

  it('returns undefined when nothing matches', () => {
    expect(findLabelByName([ux, uiUx, backend], 'frontend')).toBeUndefined()
  })

  it('returns undefined for an empty or missing label list', () => {
    expect(findLabelByName([], 'ux')).toBeUndefined()
    expect(findLabelByName(undefined, 'ux')).toBeUndefined()
  })

  it('matches nothing for an empty or whitespace-only name', () => {
    expect(findLabelByName([ux, uiUx], '')).toBeUndefined()
    expect(findLabelByName([ux, uiUx], '   ')).toBeUndefined()
  })
})
