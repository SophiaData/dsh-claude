import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('native panel lifecycle without a real browser or PTY', () => {
  it('does not start a second terminal while the first launch is pending', async () => {
    const pending = deferred<any>()
    const launch = vi.fn(() => pending.promise)
    const transport = {
      list: async () => [],
      launch,
      input: async () => undefined,
      close: async () => ({ exitCode: 0 }),
      stream: () => () => {},
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    const first = panel.launch('codex')
    const second = panel.launch('claude')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(panel.getSnapshot().phase).toBe('starting')
    pending.resolve({ sessionId: 'session-a', terminal: { id: 'terminal-a' } })
    await Promise.all([first, second])
    expect(panel.getSnapshot().phase).toBe('unknown') // a stream without ready is not running
    panel.dispose()
  })

  it('attempts to close a terminal whose creation completes after unmount', async () => {
    const pending = deferred<any>()
    const close = vi.fn(async () => ({ exitCode: 0 }))
    const transport = {
      list: async () => [],
      launch: vi.fn(() => pending.promise),
      input: async () => undefined,
      close,
      stream: vi.fn(() => () => {}),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    const starting = panel.launch('agy')
    panel.dispose()
    pending.resolve({ sessionId: 'session-a', terminal: { id: 'late-terminal' } })
    await starting
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'late-terminal' })
    expect(transport.stream).not.toHaveBeenCalled()
    expect(panel.getSnapshot().phase).toBe('starting')
  })
})
