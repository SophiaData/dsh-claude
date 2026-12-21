import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((r, j) => { resolve = r; reject = j })
  return { promise, resolve, reject }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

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
    const disposed = panel.dispose()
    pending.resolve({ sessionId: 'session-a', terminal: { id: 'late-terminal' } })
    await Promise.all([starting, disposed])
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'late-terminal' })
    expect(transport.stream).not.toHaveBeenCalled()
    expect(panel.getSnapshot().phase).toBe('idle')
  })

  it('keeps a late Host close observable until it settles and reports its rejection', async () => {
    const pending = deferred<any>(), closing = deferred<any>()
    const close = vi.fn(() => closing.promise)
    const transport = {
      list: async () => [],
      launch: vi.fn(() => pending.promise),
      input: async () => undefined,
      close,
      stream: vi.fn(() => () => {}),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    const starting = panel.launch('codex')
    const disposed = panel.dispose()
    let settled = false
    void disposed.then(() => { settled = true })
    pending.resolve({ sessionId: 'session-a', terminal: { id: 'late-terminal' } })
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(panel.getSnapshot().phase).toBe('clearing')
    await tick()
    expect(settled).toBe(false)
    closing.reject(new Error('Host refused cleanup'))
    await Promise.all([starting, disposed])
    expect(panel.getSnapshot().phase).toBe('failed')
    expect(panel.getSnapshot().error).toContain('Host refused cleanup')
  })

  it('adopts a Host-reported cleaning record after launch fails so the user can confirm close', async () => {
    const launch = vi.fn(async () => { throw new Error('native exit subscription failed') })
    const list = vi.fn(async () => [{ id: 'failed-terminal', sessionId: 'session-a', status: 'cleaning' }])
    const close = vi.fn(async () => ({ exitCode: null }))
    const stream = vi.fn(() => () => {})
    const panel = nativePanelState({
      transport: { list, launch, input: async () => undefined, close, stream },
      sessionId: 'session-a',
    })
    await panel.launch('codex')
    expect(list).toHaveBeenCalledTimes(1)
    expect(panel.getSnapshot()).toMatchObject({ phase: 'cleaning', error: 'native exit subscription failed' })
    expect(stream).not.toHaveBeenCalled()
    await panel.close()
    expect(close).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'failed-terminal' })
    expect(panel.getSnapshot().phase).toBe('unknown')
    expect(stream).not.toHaveBeenCalled()
  })

  it('publishes a new stable snapshot identity for React useSyncExternalStore', async () => {
    const pending = deferred<any>()
    const transport = {
      list: async () => [],
      launch: vi.fn(() => pending.promise),
      input: async () => undefined,
      close: async () => ({ exitCode: 0 }),
      stream: vi.fn(() => () => {}),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    const idle = panel.getSnapshot()
    expect(panel.getSnapshot()).toBe(idle)
    const running = panel.launch('claude')
    const starting = panel.getSnapshot()
    expect(starting).not.toBe(idle)
    expect(starting.phase).toBe('starting')
    expect(panel.getSnapshot()).toBe(starting)
    pending.resolve({ sessionId: 'session-a', terminal: { id: 'terminal-a' } })
    await running
    expect(panel.getSnapshot()).not.toBe(starting)
    panel.dispose()
  })
})
