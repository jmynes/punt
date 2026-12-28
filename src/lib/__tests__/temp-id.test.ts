import { describe, expect, it } from 'vitest'
import { areServerIds, isTempId } from '../temp-id'

describe('isTempId', () => {
  it('recognises the placeholder ids the client generates', () => {
    // use-projects.ts and create-ticket-dialog.tsx: `temp-${Date.now()}`
    expect(isTempId('temp-1766900000000')).toBe(true)
    // paste-tickets.ts and keyboard-shortcuts.tsx:
    // `ticket-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    expect(isTempId('ticket-1766900000000-k3j9x2a')).toBe(true)
    expect(isTempId(`ticket-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`)).toBe(true)
    expect(isTempId(`temp-${Date.now()}`)).toBe(true)
  })

  it('does not match ids and keys that exist on the server', () => {
    expect(isTempId('cmlek4yk1001ccndkyyvnsed8')).toBe(false) // cuid
    expect(isTempId('PUNT')).toBe(false) // project key
    expect(isTempId('TEMP')).toBe(false)
    expect(isTempId('TEMP-1')).toBe(false) // keys are upper case
    expect(isTempId('demo-ticket-1766900000000')).toBe(false) // demo mode ids
    expect(isTempId('demo-project-1')).toBe(false)
    expect(isTempId('ticket-1')).toBe(false) // not the generated shape
    expect(isTempId('temp-abc')).toBe(false)
    expect(isTempId('system-admin')).toBe(false)
  })

  it('treats a missing id as not temporary', () => {
    expect(isTempId('')).toBe(false)
    expect(isTempId(undefined)).toBe(false)
    expect(isTempId(null)).toBe(false)
  })
})

describe('areServerIds', () => {
  it('is true only when every id is present and none is a placeholder', () => {
    expect(areServerIds('cmlek4yk1001ccndkyyvnsed8', 'cmlek4yk1001dcndk0abcdefg')).toBe(true)
    expect(areServerIds('PUNT')).toBe(true)
    expect(areServerIds('PUNT', 'ticket-1766900000000-k3j9x2a')).toBe(false)
    expect(areServerIds('temp-1766900000000', 'cmlek4yk1001dcndk0abcdefg')).toBe(false)
    expect(areServerIds('PUNT', '')).toBe(false)
    expect(areServerIds('PUNT', undefined)).toBe(false)
    expect(areServerIds(null)).toBe(false)
  })
})
