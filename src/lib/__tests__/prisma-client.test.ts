import { describe, expect, it } from 'vitest'
import { MISSING_DATABASE_URL, resolveConnectionString } from '../prisma-client'

describe('resolveConnectionString', () => {
  it('returns the given URL unchanged', () => {
    const url = 'postgresql://punt:secret@db.example.com:5432/punt'
    expect(resolveConnectionString(url)).toBe(url)
  })

  it.each([undefined, '', '   '])('never falls back to driver defaults for %j', (value) => {
    // node-postgres would otherwise connect to PGHOST/PGUSER or localhost
    expect(resolveConnectionString(value)).toBe(MISSING_DATABASE_URL)
  })

  it('points a missing URL at a host that cannot resolve and names the cause', () => {
    const { hostname } = new URL(MISSING_DATABASE_URL)
    expect(hostname.endsWith('.invalid')).toBe(true)
    expect(hostname).toContain('database-url-is-not-set')
  })
})
