import { describe, expect, it } from 'vitest'
import { containsIgnoreCase, equalsIgnoreCase } from '../case-insensitive'

describe('equalsIgnoreCase', () => {
  it('is a case-insensitive equality filter', () => {
    expect(equalsIgnoreCase('Bob@Example.com')).toEqual({
      equals: 'Bob@Example.com',
      mode: 'insensitive',
    })
  })

  it('escapes the characters PostgreSQL would read as wildcards', () => {
    // `mode: 'insensitive'` compiles to ILIKE: an unescaped "_" matches any character
    expect(equalsIgnoreCase('john_doe@example.com').equals).toBe('john\\_doe@example.com')
    expect(equalsIgnoreCase('100%').equals).toBe('100\\%')
    expect(equalsIgnoreCase('a\\b').equals).toBe('a\\\\b')
  })
})

describe('containsIgnoreCase', () => {
  it('is a case-insensitive search for the text as typed', () => {
    expect(containsIgnoreCase('Ada')).toEqual({ contains: 'Ada', mode: 'insensitive' })
    expect(containsIgnoreCase('50%_off\\').contains).toBe('50\\%\\_off\\\\')
  })
})
