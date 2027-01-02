import { describe, expect, it } from 'vitest'
import { feedHiddenInput, parseYesNo } from '../input'

describe('feedHiddenInput', () => {
  it('collects characters typed one at a time', () => {
    let value = ''
    for (const ch of 'abc') {
      const step = feedHiddenInput(value, ch)
      expect(step.status).toBe('pending')
      expect(step.echo).toBe('*')
      value = step.value
    }
    expect(value).toBe('abc')
    expect(feedHiddenInput(value, '\r')).toMatchObject({ status: 'submitted', value: 'abc' })
  })

  it('submits when the text and Enter arrive in one chunk (paste)', () => {
    const step = feedHiddenInput('', 'Secret-Pass-123\r')
    expect(step.status).toBe('submitted')
    expect(step.value).toBe('Secret-Pass-123')
    expect(step.echo).toBe('*'.repeat(15))
    expect(step.rest).toBe('')
  })

  it.each(['\r', '\n', '\r\n'])('never keeps the line ending %j in the value', (ending) => {
    const step = feedHiddenInput('ab', `cd${ending}`)
    expect(step).toMatchObject({ status: 'submitted', value: 'abcd', rest: '' })
  })

  it('hands back what arrived after Enter for the next prompt', () => {
    const step = feedHiddenInput('', 'first\rsecond\r')
    expect(step).toMatchObject({ status: 'submitted', value: 'first', rest: 'second\r' })
  })

  it('keeps every pasted character, including spaces and symbols', () => {
    expect(feedHiddenInput('', 'p@ss/w#rd% x').value).toBe('p@ss/w#rd% x')
  })

  it('applies backspace inside a chunk and does not go below empty', () => {
    const step = feedHiddenInput('', 'abc\x7f\x7fd')
    expect(step.value).toBe('ad')
    expect(step.echo).toBe('***\b \b\b \b*')
    expect(feedHiddenInput('', '\x7f')).toMatchObject({ value: '', echo: '' })
  })

  it('removes a whole character made of two code units', () => {
    expect(feedHiddenInput('a😀', '\x7f').value).toBe('a')
  })

  it('clears the line on Ctrl+U', () => {
    expect(feedHiddenInput('abc', '\x15x')).toMatchObject({ value: 'x', echo: '\b \b\b \b\b \b*' })
  })

  it('cancels on Ctrl+C wherever it is in the chunk', () => {
    expect(feedHiddenInput('abc', 'd\x03e').status).toBe('cancelled')
  })

  it('ignores arrow keys and other escape sequences', () => {
    expect(feedHiddenInput('', 'a\x1b[Ab\x1b[200~c\x1b[201~\x1bOPd').value).toBe('abcd')
  })

  it('ignores other control characters', () => {
    expect(feedHiddenInput('', 'a\tb\x00c').value).toBe('abc')
  })
})

describe('parseYesNo', () => {
  it('takes the default for an empty answer', () => {
    expect(parseYesNo('', true)).toBe(true)
    expect(parseYesNo('  ', false)).toBe(false)
  })

  it('understands y, yes, n and no in any case', () => {
    expect(parseYesNo('Y', false)).toBe(true)
    expect(parseYesNo(' yes ', false)).toBe(true)
    expect(parseYesNo('N', true)).toBe(false)
    expect(parseYesNo('No', true)).toBe(false)
  })

  it('does not guess at anything else', () => {
    expect(parseYesNo('ye', true)).toBeNull()
    expect(parseYesNo('sure', false)).toBeNull()
  })
})
