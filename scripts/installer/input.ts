/**
 * What the installer makes of what is typed at a prompt. Pure: the terminal
 * handling around it is in `scripts/setup.ts`.
 */

export interface HiddenInputStep {
  /** The text entered so far */
  value: string
  /** `submitted` on Enter, `cancelled` on Ctrl+C */
  status: 'pending' | 'submitted' | 'cancelled'
  /** Input that arrived after Enter in the same chunk: it belongs to the next prompt */
  rest: string
  /** What to write to the terminal for this chunk (a `*` per character, erasures) */
  echo: string
}

const ERASE = '\b \b'

/** Index just past the escape sequence that starts at `start` (an ESC). */
function endOfEscapeSequence(chars: string[], start: number): number {
  const next = chars[start + 1]
  if (next === undefined) return start + 1
  if (next === '[') {
    // CSI: parameters, then one final character in the range @ to ~
    let index = start + 2
    while (index < chars.length && !/[@-~]/.test(chars[index])) index++
    return index + 1
  }
  // SS3 (ESC O x) and Alt+key (ESC x)
  return next === 'O' ? start + 3 : start + 2
}

/**
 * Apply one chunk of terminal input to a hidden (password) prompt.
 *
 * A chunk is whatever the terminal delivered at once: one key when typing, a
 * whole line with its Enter when pasting. Every character is handled on its
 * own, so the Enter at the end of a paste submits the prompt and never
 * becomes part of the value.
 */
export function feedHiddenInput(current: string, chunk: string): HiddenInputStep {
  const value = Array.from(current)
  const chars = Array.from(chunk)
  let echo = ''

  for (let index = 0; index < chars.length; index++) {
    const ch = chars[index]

    if (ch === '\r' || ch === '\n') {
      // CRLF is one line ending
      const skip = ch === '\r' && chars[index + 1] === '\n' ? 2 : 1
      return {
        value: value.join(''),
        status: 'submitted',
        rest: chars.slice(index + skip).join(''),
        echo,
      }
    }
    if (ch === '\x03') {
      return { value: value.join(''), status: 'cancelled', rest: '', echo }
    }
    if (ch === '\x7f' || ch === '\b') {
      if (value.length > 0) {
        value.pop()
        echo += ERASE
      }
      continue
    }
    if (ch === '\x15') {
      // Ctrl+U: start the line again
      echo += ERASE.repeat(value.length)
      value.length = 0
      continue
    }
    if (ch === '\x1b') {
      index = endOfEscapeSequence(chars, index) - 1
      continue
    }
    if (ch < ' ') continue

    value.push(ch)
    echo += '*'
  }

  return { value: value.join(''), status: 'pending', rest: '', echo }
}

/**
 * Read a yes/no answer. An empty answer takes the default; anything that is
 * not yes or no is `null`, so the caller asks again instead of guessing.
 */
export function parseYesNo(answer: string, defaultYes: boolean): boolean | null {
  const text = answer.trim().toLowerCase()
  if (text === '') return defaultYes
  if (text === 'y' || text === 'yes') return true
  if (text === 'n' || text === 'no') return false
  return null
}
