import { describe, expect, it } from 'vitest'
import { terminalOutputDelta } from '../src/terminal-render.js'

describe('read-only terminal renderer input', () => {
  it('writes only appended raw control sequences and never interprets markup', () => {
    const first = '\x1b[2J\x1b[H<b>not html</b>'
    expect(terminalOutputDelta('', first)).toEqual({ reset: false, write: first })
    const second = '\x1b[2J\x1b[H<b>not html</b>\x1b[31mred\x1b[0m'
    expect(terminalOutputDelta(first, second)).toEqual({ reset: false, write: '\x1b[31mred\x1b[0m' })
    expect(terminalOutputDelta(second, second)).toEqual({ reset: false, write: '' })
  })

  it('resets a screen when a new attachment clears its text or the bounded transcript drops its prefix', () => {
    expect(terminalOutputDelta('old screen', '')).toEqual({ reset: true, write: '' })
    expect(terminalOutputDelta('', '')).toEqual({ reset: false, write: '' })
    expect(terminalOutputDelta('old screen', 'new screen')).toEqual({ reset: true, write: 'new screen' })
    expect(terminalOutputDelta('abc\nold', 'c\nold\nnext')).toEqual({ reset: true, write: 'c\nold\nnext' })
  })
})
