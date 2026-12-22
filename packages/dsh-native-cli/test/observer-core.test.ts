import { expect, it, vi } from 'vitest'
import { nativeObserverState } from '../src/observer-core.js'

const row = {
  id: 'terminal-a', terminalId: 'terminal-a', sessionId: 'session-a', preset: 'claude',
  cwd: 'C:\\owner-a', pid: 5100, cols: 100, rows: 28, status: 'running', exitCode: null,
  startedAt: '2026-12-22T00:00:00.000Z',
}

it('observes the original terminal through list/stream only and never exposes terminal controls', async () => {
  let onItem!: (item: any) => void
  let onFailure!: (error: Error) => void
  const stop = vi.fn()
  const list = vi.fn(async () => [row])
  const stream = vi.fn((_request: any, item: typeof onItem, fail: typeof onFailure) => {
    onItem = item
    onFailure = fail
    return stop
  })
  const launch = vi.fn(() => { throw new Error('observer must not launch') })
  const input = vi.fn(() => { throw new Error('observer must not send input') })
  const resize = vi.fn(() => { throw new Error('observer must not resize') })
  const close = vi.fn(() => { throw new Error('observer must not close') })
  const observer = nativeObserverState({ transport: { list, stream, launch, input, resize, close }, row })
  expect(Object.keys(observer).sort()).toEqual(['dispose', 'getSnapshot', 'readOutput', 'refresh', 'subscribe'])
  expect(Object.isFrozen(observer)).toBe(true)
  expect(observer.getSnapshot()).toMatchObject({ phase: 'idle', text: '', outputRevision: 0 })
  const notified = vi.fn()
  const unsubscribe = observer.subscribe(notified)

  await observer.refresh()
  expect(list).toHaveBeenCalledWith({ sessionId: 'session-a' })
  expect(stream).toHaveBeenCalledTimes(1)
  expect(stream.mock.calls[0][0]).toEqual({ sessionId: 'session-a', id: 'terminal-a' })
  onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })
  await vi.waitFor(() => expect(observer.getSnapshot().phase).toBe('running'))
  onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('other-session-visible').toString('base64') })
  await vi.waitFor(() => expect(observer.getSnapshot().text).toContain('other-session-visible'))
  const snapshot = observer.getSnapshot()
  expect(observer.readOutput(snapshot.renderEpoch, null)).toMatchObject({
    reset: true, text: expect.stringContaining('other-session-visible'),
  })
  expect(notified).toHaveBeenCalled()
  await observer.refresh()
  expect(list).toHaveBeenCalledTimes(1)
  expect(stream).toHaveBeenCalledTimes(1)
  onFailure(new Error('remote-access/denied'))
  expect(observer.getSnapshot().error).toBe('remote-access/denied')
  for (const action of [launch, input, resize, close]) expect(action).not.toHaveBeenCalled()

  observer.dispose()
  observer.dispose()
  expect(stop).toHaveBeenCalledTimes(1)
  const afterDispose = observer.getSnapshot()
  onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('late').toString('base64') })
  expect(observer.getSnapshot()).toBe(afterDispose)
  expect(observer.readOutput(afterDispose.renderEpoch, null)).toBeUndefined()
  unsubscribe()
  await observer.refresh()
  expect(list).toHaveBeenCalledTimes(1)
  expect(stream).toHaveBeenCalledTimes(1)
  for (const action of [launch, input, resize, close]) expect(action).not.toHaveBeenCalled()
})

it('requires an original owner-bound identity and permits no list/stream on malformed input', () => {
  const list = vi.fn(async () => [])
  const stream = vi.fn(() => vi.fn())
  expect(() => nativeObserverState({ transport: { list, stream }, row: { ...row, terminalId: 'terminal-other' } })).toThrow('只读观察需要已归属的原始终端标识')
  expect(() => nativeObserverState({ transport: { list, stream }, row: { ...row, sessionId: '' } })).toThrow('只读观察需要已归属的原始终端标识')
  expect(() => nativeObserverState({ transport: { list }, row })).toThrow('只读观察缺少清单或输出流能力')
  expect(list).not.toHaveBeenCalled()
  expect(stream).not.toHaveBeenCalled()
})

it('does not follow a replacement terminal ID after the original observation exits', async () => {
  let onItem!: (item: any) => void
  const list = vi.fn(async () => [row])
    .mockResolvedValueOnce([row])
    .mockResolvedValueOnce([{ ...row, id: 'terminal-new', terminalId: 'terminal-new', pid: 5200 }])
  const stream = vi.fn((_request: any, item: typeof onItem) => { onItem = item; return vi.fn() })
  const input = vi.fn(async () => undefined)
  const observer = nativeObserverState({ transport: { list, stream, input }, row })
  await observer.refresh()
  onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })
  onItem({ type: 'closed', id: 'terminal-a', exitCode: 0 })
  await vi.waitFor(() => expect(observer.getSnapshot().phase).toBe('exited'))
  await observer.refresh()
  expect(list).toHaveBeenCalledTimes(2)
  expect(stream).toHaveBeenCalledTimes(1)
  expect(stream.mock.calls[0][0]).toEqual({ sessionId: 'session-a', id: 'terminal-a' })
  expect(observer.getSnapshot()).toMatchObject({ phase: 'idle', text: '' })
  expect(input).not.toHaveBeenCalled()
  observer.dispose()
})
