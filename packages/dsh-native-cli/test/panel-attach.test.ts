import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

type Item = (item: unknown) => boolean
const ready = (id: string) => ({ type: 'ready', id, snapshotBytes: 0 })
const terminal = { id: 'terminal-a', status: 'running', exitCode: null as number | null }

describe('native panel attaches observations instead of trusting a listed running row', () => {
  it('keeps input disabled on refresh until the matching terminal stream is ready', async () => {
    let onItem!: Item
    const stop = vi.fn()
    const input = vi.fn(async () => undefined)
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return stop })
    const transport = {
      list: vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }]),
      launch: vi.fn(), input, close: vi.fn(),
      stream,
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    expect(stream).toHaveBeenCalledTimes(1)
    expect(panel.getSnapshot().phase).toBe('unknown')
    await panel.input('must-not-send')
    expect(input).not.toHaveBeenCalled()
    expect(onItem(ready('terminal-a'))).toBe(false)
    expect(panel.getSnapshot().phase).toBe('running')
    await panel.input('hello')
    expect(input).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-a', text: 'hello' })
    expect(onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('visible').toString('base64') })).toBe(false)
    expect(panel.getSnapshot().text).toBe('visible')
    expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })).toBe(true)
    expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7, text: 'visible' })
    await panel.input('after-exit')
    expect(input).toHaveBeenCalledTimes(1)
    panel.dispose()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('copies the exit code of an already exited row without opening a stream', async () => {
    const stream = vi.fn()
    const input = vi.fn(async () => undefined)
    const transport = {
      list: vi.fn(async () => [{ ...terminal, sessionId: 'session-a', status: 'exited', exitCode: 19 }]),
      launch: vi.fn(), input, close: vi.fn(), stream,
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 19 })
    expect(stream).not.toHaveBeenCalled()
    await panel.input('ignored')
    expect(input).not.toHaveBeenCalled()
    panel.dispose()
  })

  it('rejects a mismatched id or extra field and cancels that observation', async () => {
    let onItem!: Item
    const stop = vi.fn()
    const transport = {
      list: vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }]),
      launch: vi.fn(), input: vi.fn(), close: vi.fn(),
      stream: vi.fn((_request, listener: Item) => { onItem = listener; return stop }),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    expect(onItem({ type: 'ready', id: 'other-terminal', snapshotBytes: 0 })).toBe(false)
    expect(panel.getSnapshot().phase).toBe('unknown')
    expect(panel.getSnapshot().error).toContain('不属于当前终端')
    expect(stop).toHaveBeenCalledTimes(1)
    expect(onItem(ready('terminal-a'))).toBe(false)
    expect(panel.getSnapshot().phase).toBe('unknown')
    panel.dispose()
  })

  it('accepts a closed notification with unknown code and permits a fresh launched terminal', async () => {
    let onItem!: Item
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal } }))
    const transport = {
      list: vi.fn(async () => []), launch, input: vi.fn(async () => undefined), close: vi.fn(),
      stream: vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() }),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.launch('codex')
    expect(onItem(ready('terminal-a'))).toBe(false)
    expect(panel.getSnapshot().phase).toBe('running')
    expect(onItem({ type: 'closed', id: 'terminal-a', exitCode: null })).toBe(true)
    expect(panel.getSnapshot()).toMatchObject({ phase: 'closed', exitCode: null })
    await panel.input('not-running')
    expect(transport.input).not.toHaveBeenCalled()
    await panel.launch('codex')
    expect(launch).toHaveBeenCalledTimes(2)
    panel.dispose()
  })

  it('does not clear a terminal on a malformed close receipt and can verify a retry', async () => {
    let onItem!: Item
    const close = vi.fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ exitCode: 0 })
    const transport = {
      list: vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }]),
      launch: vi.fn(), input: vi.fn(async () => undefined), close,
      stream: vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() }),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    await panel.close()
    expect(panel.getSnapshot().phase).toBe('failed')
    expect(panel.getSnapshot().error).toContain('关闭回执无效')
    await panel.input('still-owned')
    expect(transport.input).not.toHaveBeenCalled()
    await panel.close()
    expect(close).toHaveBeenCalledTimes(2)
    expect(panel.getSnapshot().phase).toBe('idle')
    panel.dispose()
  })

  it('reconciles a peer-closed terminal before launching again from the old exited view', async () => {
    let onItem!: Item
    const list = vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }])
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal, id: 'terminal-b' } }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list, launch, input: vi.fn(async () => undefined), close: vi.fn(), stream }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })
    expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7 })
    list.mockResolvedValueOnce([])
    await panel.launch('claude')
    expect(list).toHaveBeenCalledTimes(2)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(stream).toHaveBeenCalledTimes(2)
    expect(panel.getSnapshot().phase).toBe('unknown')
    expect(onItem(ready('terminal-b'))).toBe(false)
    expect(panel.getSnapshot().phase).toBe('running')
    panel.dispose()
  })

  it('recovers when closing an old id fails because a peer already removed it, then permits a new launch', async () => {
    let onItem!: Item
    const list = vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }])
    const close = vi.fn(async () => { throw new Error('当前原生终端不存在') })
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal, id: 'terminal-b' } }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list, launch, input: vi.fn(async () => undefined), close, stream }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })
    list.mockResolvedValueOnce([])
    await panel.close()
    expect(close).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-a' })
    expect(panel.getSnapshot()).toMatchObject({ phase: 'idle', error: null, exitCode: null })
    await panel.launch('claude')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(stream).toHaveBeenCalledTimes(2)
    panel.dispose()
  })

  it('adopts a different Host row after a stale-close failure without closing that new id', async () => {
    let onItem!: Item
    const list = vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }])
    const close = vi.fn(async () => { throw new Error('当前原生终端不存在') })
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list, launch: vi.fn(), input: vi.fn(async () => undefined), close, stream }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })
    list.mockResolvedValueOnce([{ ...terminal, id: 'terminal-new', sessionId: 'session-a' }])
    await panel.close()
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-a' })
    expect(stream).toHaveBeenCalledTimes(2)
    expect(panel.getSnapshot().phase).toBe('unknown')
    onItem(ready('terminal-new'))
    await panel.input('to-new-owner')
    expect(transport.input).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-new', text: 'to-new-owner' })
    panel.dispose()
  })

  it('ends the observer as unknown when cleanup is unconfirmed and refuses blind input or relaunch', async () => {
    let onItem!: Item
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...terminal } }))
    const transport = {
      list: vi.fn(async () => [{ ...terminal, status: 'cleaning', sessionId: 'session-a' }]),
      launch, input: vi.fn(async () => undefined), close: vi.fn(), stream: vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() }),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.launch('codex')
    onItem(ready('terminal-a'))
    expect(onItem({ type: 'unconfirmed', id: 'terminal-a', message: '未能确认原生终端已回收；请重试关闭或检查宿主进程' })).toBe(true)
    expect(panel.getSnapshot()).toMatchObject({ phase: 'unknown', error: '未能确认原生终端已回收；请重试关闭或检查宿主进程' })
    await panel.input('must-not-submit')
    expect(transport.input).not.toHaveBeenCalled()
    await panel.launch('claude')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(transport.list).toHaveBeenCalledTimes(1)
    expect(panel.getSnapshot().phase).toBe('cleaning')
    panel.dispose()
  })

  it('does not hide a non-zero code learned during close behind the idle state', async () => {
    let onItem!: Item
    const transport = {
      list: vi.fn(async () => [{ ...terminal, sessionId: 'session-a' }]),
      launch: vi.fn(), input: vi.fn(async () => undefined), close: vi.fn(async () => ({ exitCode: 7 })),
      stream: vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() }),
    }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    await panel.close()
    expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7 })
    await panel.input('closed')
    expect(transport.input).not.toHaveBeenCalled()
    panel.dispose()
  })
})
