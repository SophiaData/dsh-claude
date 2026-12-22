import { describe, expect, it, vi } from 'vitest'
import { isRawModeExitShortcut, nativePanelState, terminalKeyData } from '../src/panel-core.js'

type Item = (item: unknown) => boolean
const key = (value: string, modifiers: Record<string, unknown> = {}) => ({ key: value, ...modifiers })
const terminal = { id: 'terminal-a', status: 'running', exitCode: null }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

async function runningPanel(input: (request: any) => Promise<unknown>) {
  let onItem!: Item
  const transport = {
    list: vi.fn(async (): Promise<any[]> => []), launch: vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal } })),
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
  it('recognizes the documented keyboard exit without sending it to the TUI', () => {
    const chord = key('Backspace', { ctrlKey: true, shiftKey: true })
    expect(isRawModeExitShortcut(chord)).toBe(true)
    expect(terminalKeyData(chord)).toBeNull()
    expect(isRawModeExitShortcut(key('Backspace', { ctrlKey: true }))).toBe(false)
    expect(isRawModeExitShortcut(key('Backspace', { ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false)
    expect(isRawModeExitShortcut(key('Backspace', { ctrlKey: true, shiftKey: true, metaKey: true }))).toBe(false)
    expect(isRawModeExitShortcut(key('Delete', { ctrlKey: true, shiftKey: true }))).toBe(false)
    expect(isRawModeExitShortcut(key('Backspace', { ctrlKey: true, shiftKey: true, isComposing: true }))).toBe(false)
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
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: null, inputPaused: true, inputError: 'native write failed' })
      await panel.input('\r')
      expect(input).toHaveBeenCalledTimes(1)
    } finally { panel.dispose() }
  })

  it('requires explicit Host confirmation before accepting fresh input after a failure', async () => {
    let failed = false
    const input = vi.fn(async (request: { text: string }) => {
      if (!failed) { failed = true; throw new Error('native write failed') }
    })
    const { panel, transport, onItem } = await runningPanel(input)
    try {
      await panel.input('a')
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, inputError: 'native write failed' })
      transport.list.mockResolvedValueOnce([{ ...terminal, sessionId: 'session-a' }])
      await expect(panel.resumeInput()).resolves.toBe(true)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: false, inputError: null, error: null })
      await panel.input('confirmed')
      expect(input).toHaveBeenCalledTimes(2)
      expect(input.mock.calls[1][0]).toMatchObject({ sessionId: 'session-a', id: 'terminal-a', text: 'confirmed' })
      // The list response is a fresh object for the same Host id. It must not
      // replace the row captured by the still-installed stream observer.
      expect(onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('after-resume').toString('base64') })).toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', text: 'after-resume', inputPaused: false })
      expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })).toBe(true)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7, error: null })
      await panel.input('after-exit')
      expect(input).toHaveBeenCalledTimes(2)
    } finally { panel.dispose() }
  })

  it('ignores stale resume replies after a later exit or a newer failed write', async () => {
    let failures = 0
    const input = vi.fn(async () => { failures++; throw new Error(`write failed ${failures}`) })
    const { panel, transport, onItem } = await runningPanel(input)
    const firstList = deferred<any[]>()
    const secondList = deferred<any[]>()
    const thirdList = deferred<any[]>()
    try {
      await panel.input('first')
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, inputError: 'write failed 1' })
      transport.list.mockReturnValueOnce(firstList.promise).mockReturnValueOnce(secondList.promise)
      const firstResume = panel.resumeInput()
      const secondResume = panel.resumeInput()
      await vi.waitFor(() => expect(transport.list).toHaveBeenCalledTimes(2))
      firstList.resolve([{ ...terminal, sessionId: 'session-a' }])
      await expect(firstResume).resolves.toBe(true)
      // A new write can fail again while the second, older resume is pending.
      await panel.input('second')
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, inputError: 'write failed 2' })
      secondList.resolve([{ ...terminal, sessionId: 'session-a' }])
      await expect(secondResume).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, inputError: 'write failed 2', error: null })
      // A pending resume reply also cannot revive the panel after a real exit.
      transport.list.mockReturnValueOnce(thirdList.promise)
      const exitResume = panel.resumeInput()
      await vi.waitFor(() => expect(transport.list).toHaveBeenCalledTimes(3))
      expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })).toBe(true)
      thirdList.resolve([{ ...terminal, sessionId: 'session-a' }])
      await expect(exitResume).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7, inputPaused: false, error: null })
    } finally {
      firstList.resolve([]); secondList.resolve([]); thirdList.resolve([])
      panel.dispose()
    }
  })

  it('keeps input paused if the Host cannot confirm that the same terminal is running', async () => {
    let reject!: (error: Error) => void
    const input = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const { panel, transport } = await runningPanel(input)
    try {
      const first = panel.input('a')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      reject(new Error('native write failed'))
      await first
      transport.list.mockRejectedValueOnce(new Error('Host list unavailable'))
      await expect(panel.resumeInput()).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, error: null })
      expect(panel.getSnapshot().inputError).toContain('Host list unavailable')
      await panel.input('not-sent')
      expect(input).toHaveBeenCalledTimes(1)
    } finally { panel.dispose() }
  })

  it('shows a real exit instead of a stale write error when the terminal ends while paused', async () => {
    let reject!: (error: Error) => void
    const input = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const { panel, onItem } = await runningPanel(input)
    try {
      const first = panel.input('a')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      reject(new Error('native write failed'))
      await first
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', inputPaused: true, error: null })
      expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })).toBe(true)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7, error: null, inputPaused: false, inputError: null })
      await expect(panel.resumeInput()).resolves.toBe(false)
      expect(input).toHaveBeenCalledTimes(1)
    } finally { panel.dispose() }
  })

  it('does not let a late chunk revive a Host-confirmed cleaning terminal', async () => {
    for (const ending of [
      { type: 'closed', exitCode: 7, phase: 'exited', error: null },
      { type: 'unconfirmed', message: '回收未确认', phase: 'unknown', error: '回收未确认' },
    ]) {
      let reject!: (error: Error) => void
      const input = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail }))
      const { panel, transport, onItem } = await runningPanel(input)
      try {
        const first = panel.input('a')
        await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
        reject(new Error('native write failed'))
        await first
        transport.list.mockResolvedValueOnce([{ ...terminal, status: 'cleaning', sessionId: 'session-a' }])
        await expect(panel.resumeInput()).resolves.toBe(false)
        expect(panel.getSnapshot()).toMatchObject({ phase: 'cleaning', inputPaused: false, inputError: null, error: null })
        expect(onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('late bytes').toString('base64') })).toBe(false)
        expect(panel.getSnapshot()).toMatchObject({ phase: 'cleaning', text: 'late bytes' })
        await panel.input('must-not-send')
        expect(input).toHaveBeenCalledTimes(1)
        expect(onItem({ type: ending.type, id: 'terminal-a', ...(ending.type === 'closed' ? { exitCode: ending.exitCode } : { message: ending.message }) })).toBe(true)
        expect(panel.getSnapshot()).toMatchObject({ phase: ending.phase, error: ending.error })
      } finally { panel.dispose() }
    }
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

  it('does not queue input for a terminal attached by refresh behind an old pending write', async () => {
    let rejectOld!: (error: Error) => void
    const first = { ...terminal, sessionId: 'session-a' }
    const input = vi.fn((request: { text: string }) => request.text === 'old'
      ? new Promise<void>((_resolve, reject) => { rejectOld = reject }) : Promise.resolve())
    const { panel, transport, onItem } = await runningPanel(input)
    try {
      const old = panel.input('old')
      await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(1))
      expect(onItem({ type: 'closed', id: 'terminal-a', exitCode: 0 })).toBe(true)
      transport.list.mockResolvedValueOnce([{ ...terminal, id: 'terminal-b', sessionId: 'session-a' }])
      await panel.refresh()
      expect(transport.stream).toHaveBeenCalledTimes(2)
      const onReplacement = transport.stream.mock.calls[1][1] as Item
      expect(onReplacement({ type: 'ready', id: 'terminal-b', snapshotBytes: 0 })).toBe(false)
      const fresh = panel.input('new')
      await expect(Promise.race([
        fresh.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 150)),
      ])).resolves.toBe(true)
      expect(input).toHaveBeenCalledTimes(2)
      expect(input.mock.calls.map(call => call[0])).toEqual([
        { sessionId: 'session-a', id: 'terminal-a', text: 'old' },
        { sessionId: 'session-a', id: 'terminal-b', text: 'new' },
      ])
      rejectOld(new Error('late old write failed'))
      await old
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: null, inputPaused: false })
    } finally { panel.dispose() }
  })
})
