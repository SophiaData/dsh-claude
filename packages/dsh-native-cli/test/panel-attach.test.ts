import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

type Item = (item: unknown) => boolean
const ready = (id: string) => ({ type: 'ready', id, snapshotBytes: 0 })
const terminal = { id: 'terminal-a', status: 'running', exitCode: null as number | null }
function deferred<T>() {
  let resolve!: (value:T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, fail) => { resolve = res; reject = fail })
  return { promise, resolve, reject }
}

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

  it('ignores a late empty list from an old close after a newer launch attached its terminal', async () => {
    let onItem!: Item
    const oldCloseList = deferred<any[]>()
    const launchList = deferred<any[]>()
    const a = { ...terminal, sessionId: 'session-a' }
    const b = { ...terminal, id: 'terminal-b', sessionId: 'session-a' }
    const list = vi.fn()
      .mockResolvedValueOnce([a])
      .mockReturnValueOnce(oldCloseList.promise)
      .mockReturnValueOnce(launchList.promise)
    const close = vi.fn(async () => { throw new Error('old owner is already gone') })
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: b }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const input = vi.fn(async () => undefined)
    const panel = nativePanelState({ transport: { list, launch, input, close, stream }, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    const closing = panel.close()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    const launching = panel.launch('claude')
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3))
    launchList.resolve([])
    await launching
    expect(stream).toHaveBeenCalledTimes(2)
    expect(onItem(ready('terminal-b'))).toBe(false)
    onItem({ type: 'chunk', id: 'terminal-b', b64: Buffer.from('new-view').toString('base64') })
    oldCloseList.resolve([])
    await closing
    expect(panel.getSnapshot()).toMatchObject({ phase: 'running', text: 'new-view', error: null })
    await panel.input('to-new-terminal')
    expect(input).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-b', text: 'to-new-terminal' })
    panel.dispose()
  })

  it('does not launch after a later close succeeds while an older reconciliation list is pending', async () => {
    let onItem!: Item
    const launchList = deferred<any[]>()
    const a = { ...terminal, sessionId: 'session-a' }
    const list = vi.fn().mockResolvedValueOnce([a]).mockReturnValueOnce(launchList.promise)
    const launch = vi.fn()
    const close = vi.fn(async () => ({ exitCode: 0 }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const form = { list, launch, close, stream, input: vi.fn(async () => undefined) }
    const panel = nativePanelState({ transport: form, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    onItem({ type: 'exit', id: 'terminal-a', exitCode: 3 })
    const launching = panel.launch('claude')
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    await panel.close()
    expect(panel.getSnapshot()).toMatchObject({ phase: 'idle', exitCode: 0 })
    launchList.resolve([a])
    await launching
    expect(launch).not.toHaveBeenCalled()
    expect(panel.getSnapshot()).toMatchObject({ phase: 'idle', exitCode: 0 })
    expect(stream).toHaveBeenCalledTimes(1)
    panel.dispose()
  })

  it('ignores a late reconciliation list rejection after a newer close already succeeded', async () => {
    let onItem!: Item
    const launchList = deferred<any[]>()
    const a = { ...terminal, sessionId: 'session-a' }
    const list = vi.fn().mockResolvedValueOnce([a]).mockReturnValueOnce(launchList.promise)
    const launch = vi.fn()
    const close = vi.fn(async () => ({ exitCode: 0 }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list, launch, close, stream, input: vi.fn(async () => undefined) }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.refresh()
    onItem(ready('terminal-a'))
    onItem({ type: 'exit', id: 'terminal-a', exitCode: 3 })
    const launching = panel.launch('claude')
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    await panel.close()
    expect(panel.getSnapshot()).toMatchObject({ phase: 'idle', exitCode: 0 })
    launchList.reject(new Error('late list timeout'))
    await launching
    expect(launch).not.toHaveBeenCalled()
    expect(list).toHaveBeenCalledTimes(2)
    expect(panel.getSnapshot()).toMatchObject({ phase: 'idle', exitCode: 0, error: null })
    panel.dispose()
  })

  it('does not let a stale refresh rejection overwrite a terminal attached by a newer launch', async () => {
    let onItem!: Item
    const oldRefresh = deferred<any[]>()
    const b = { ...terminal, id: 'terminal-b', sessionId: 'session-a' }
    const list = vi.fn().mockReturnValueOnce(oldRefresh.promise)
    const launch = vi.fn(async () => ({ sessionId: 'session-a', terminal: b }))
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list, launch, stream, input: vi.fn(async () => undefined), close: vi.fn() }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    const refreshing = panel.refresh()
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1))
    await panel.launch('claude')
    expect(onItem(ready('terminal-b'))).toBe(false)
    oldRefresh.reject(new Error('old refresh timed out'))
    await refreshing
    expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: null })
    panel.dispose()
  })

  it('does not paint a late input rejection over a newer running terminal', async () => {
    let onItem!: Item
    const oldInput = deferred<undefined>()
    const first = { ...terminal, sessionId: 'session-a' }
    const second = { ...terminal, id: 'terminal-b', sessionId: 'session-a' }
    const launch = vi.fn()
      .mockResolvedValueOnce({ sessionId: 'session-a', terminal: first })
      .mockResolvedValueOnce({ sessionId: 'session-a', terminal: second })
    const stream = vi.fn((_request, listener: Item) => { onItem = listener; return vi.fn() })
    const transport = { list: vi.fn(async () => []), launch, stream, input: vi.fn(() => oldInput.promise), close: vi.fn() }
    const panel = nativePanelState({ transport, sessionId: 'session-a' })
    await panel.launch('codex')
    onItem(ready('terminal-a'))
    const sending = panel.input('old command')
    expect(transport.input).toHaveBeenCalledTimes(1)
    expect(onItem({ type: 'closed', id: 'terminal-a', exitCode: 7 })).toBe(true)
    await panel.launch('claude')
    expect(onItem(ready('terminal-b'))).toBe(false)
    onItem({ type: 'chunk', id: 'terminal-b', b64: Buffer.from('new terminal').toString('base64') })
    oldInput.reject(new Error('late write denied'))
    await sending
    expect(panel.getSnapshot()).toMatchObject({ phase: 'running', error: null, text: 'new terminal' })
    panel.dispose()
  })
})
