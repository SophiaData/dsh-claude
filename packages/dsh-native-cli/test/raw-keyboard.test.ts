import { describe, expect, it, vi } from 'vitest'
import { nativePanelState, terminalKeyData } from '../src/panel-core.js'

type Item = (item: unknown) => boolean
const key = (value: string, modifiers: Record<string, unknown> = {}) => ({ key: value, ...modifiers })
const terminal = { id: 'terminal-a', status: 'running', exitCode: null }

async function runningPanel(input: (request: any) => Promise<unknown>) {
  let onItem!: Item
  const transport = {
    list: async () => [], launch: vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal } })),
    input, close: vi.fn(async () => ({ exitCode: 0 })),
    stream: vi.fn((_request: unknown, listener: Item) => { onItem = listener; return vi.fn() }),
  }
  const panel = nativePanelState({ transport, sessionId: 'session-a' })
  await panel.launch('codex')
  expect(onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })).toBe(false)
  return { panel, transport, onItem }
}

describe('opt-in native terminal raw keys', () => {
  it('maps printable text, editing keys and common control sequences without mutating them', () => {
    expect(terminalKeyData(key('a'))).toBe('a')
    expect(terminalKeyData(key('A', { shiftKey: true }))).toBe('A')
    expect(terminalKeyData(key(' '))).toBe(' ')
    expect(terminalKeyData(key('中'))).toBe('中')
    expect(terminalKeyData(key('😀'))).toBe('😀')
    expect(terminalKeyData(key('Enter'))).toBe('\r')
    expect(terminalKeyData(key('Tab'))).toBe('\t')
    expect(terminalKeyData(key('Tab', { shiftKey: true }))).toBe('\x1b[Z')
    expect(terminalKeyData(key('Backspace'))).toBe('\x7f')
    expect(terminalKeyData(key('Escape'))).toBe('\x1b')
    expect(terminalKeyData(key('Delete'))).toBe('\x1b[3~')
    expect(terminalKeyData(key('ArrowUp'))).toBe('\x1b[A')
    expect(terminalKeyData(key('ArrowDown'))).toBe('\x1b[B')
    expect(terminalKeyData(key('ArrowRight'))).toBe('\x1b[C')
    expect(terminalKeyData(key('ArrowLeft'))).toBe('\x1b[D')
    expect(terminalKeyData(key('Home'))).toBe('\x1b[H')
    expect(terminalKeyData(key('End'))).toBe('\x1b[F')
    expect(terminalKeyData(key('F1'))).toBe('\x1bOP')
    expect(terminalKeyData(key('F12'))).toBe('\x1b[24~')
  })

  it('maps Ctrl letters and punctuation to control bytes', () => {
    expect(terminalKeyData(key('c', { ctrlKey: true }))).toBe('\x03')
    expect(terminalKeyData(key('C', { ctrlKey: true, shiftKey: true }))).toBe('\x03')
    expect(terminalKeyData(key('d', { ctrlKey: true }))).toBe('\x04')
    expect(terminalKeyData(key('z', { ctrlKey: true }))).toBe('\x1a')
    expect(terminalKeyData(key('[', { ctrlKey: true }))).toBe('\x1b')
    expect(terminalKeyData(key(' ', { ctrlKey: true }))).toBe('\x00')
    expect(terminalKeyData(key('Enter', { ctrlKey: true }))).toBe('\n')
    expect(Buffer.from(terminalKeyData(key('c', { ctrlKey: true }))!, 'utf8')).toEqual(Buffer.from([3]))
  })

  it('leaves IME composition and Alt/Meta/unknown browser shortcuts to the browser', () => {
    expect(terminalKeyData(key('Enter', { isComposing: true }))).toBeNull()
    expect(terminalKeyData(key('Process', { keyCode: 229 }))).toBeNull()
    expect(terminalKeyData(key('Process'))).toBeNull()
    expect(terminalKeyData(key('Dead'))).toBeNull()
    expect(terminalKeyData(key('Unidentified'))).toBeNull()
    expect(terminalKeyData(key('c', { ctrlKey: true, altKey: true }))).toBeNull()
    expect(terminalKeyData(key('c', { ctrlKey: true, metaKey: true }))).toBeNull()
    expect(terminalKeyData(key('c', { altKey: true }))).toBeNull()
    expect(terminalKeyData(key('a', { metaKey: true }))).toBeNull()
    expect(terminalKeyData(key('1', { ctrlKey: true }))).toBeNull()
    expect(terminalKeyData(null as any)).toBeNull()
  })
})

describe('ordered raw writes through the native panel view', () => {
  it('keeps rapid keys in invocation order even when the first Host write is pending', async () => {
    let release!: () => void
    const order: string[] = []
    const input = vi.fn((request: { text: string }) => {
      order.push(request.text)
      return request.text === 'a' ? new Promise<void>(resolve => { release = resolve }) : Promise.resolve()
    })
    const { panel, transport } = await runningPanel(input)
    try {
      const first = panel.input('a')
      const arrows = panel.input('\x1b[A')
      const last = panel.input('\r')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      expect(order).toEqual(['a'])
      release()
      await Promise.all([first, arrows, last])
      expect(order).toEqual(['a', '\x1b[A', '\r'])
      expect(transport.input).toHaveBeenCalledTimes(3)
      expect(transport.input.mock.calls.map(call => call[0].id)).toEqual(['terminal-a', 'terminal-a', 'terminal-a'])
    } finally { panel.dispose() }
  })

  it('stops later queued keys after a write failure instead of sending them out of order', async () => {
    let reject!: (error: Error) => void
    const input = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const { panel } = await runningPanel(input)
    try {
      const first = panel.input('a')
      const second = panel.input('\x1b[B')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      reject(new Error('native write failed'))
      await Promise.all([first, second])
      expect(input).toHaveBeenCalledTimes(1)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: 'native write failed' })
    } finally { panel.dispose() }
  })

  it('lets input to a replacement terminal proceed while an old write is still pending', async () => {
    let rejectOld!: (error: Error) => void
    const first = { ...terminal, sessionId: 'session-a' }
    const second = { ...terminal, id: 'terminal-b', sessionId: 'session-a' }
    const input = vi.fn((request: { text: string }) => request.text === 'old'
      ? new Promise<void>((_resolve, reject) => { rejectOld = reject }) : Promise.resolve())
    let onItem!: Item
    const launch = vi.fn()
      .mockResolvedValueOnce({ sessionId: 'session-a', terminal: first })
      .mockResolvedValueOnce({ sessionId: 'session-a', terminal: second })
    const stream = vi.fn((_request: unknown, listener: Item) => { onItem = listener; return vi.fn() })
    const panel = nativePanelState({
      transport: { list: vi.fn(async () => []), launch, input, stream, close: vi.fn() }, sessionId: 'session-a',
    })
    try {
      await panel.launch('codex')
      onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })
      const old = panel.input('old')
      const oldQueued = panel.input('old queued key')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 0 })).toBe(true)
      await panel.launch('claude')
      expect(onItem({ type: 'ready', id: 'terminal-b', snapshotBytes: 0 })).toBe(false)
      const fresh = panel.input('new')
      await fresh
      expect(input.mock.calls.map(call => call[0])).toEqual([
        { sessionId: 'session-a', id: 'terminal-a', text: 'old' },
        { sessionId: 'session-a', id: 'terminal-b', text: 'new' },
      ])
      rejectOld(new Error('late old write failed'))
      await Promise.all([old, oldQueued])
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: null })
    } finally { panel.dispose() }
  })
})
