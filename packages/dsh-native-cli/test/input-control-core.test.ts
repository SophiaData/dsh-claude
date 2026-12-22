import { expect, it, vi } from 'vitest'
import { nativeInputControlState } from '../src/input-control-core.js'

const row = {
  id: 'terminal-a', terminalId: 'terminal-a', sessionId: 'session-a', preset: 'claude',
  cwd: 'C:\\owner-a', pid: 5100, cols: 100, rows: 28, status: 'running', exitCode: null,
  startedAt: '2026-12-22T00:00:00.000Z',
}

it('sends only original-target text, displays replay, and keeps launch/resize/close unreachable', async () => {
  let onItem!: (item: any) => void
  const stop = vi.fn()
  const list = vi.fn(async () => [row])
  const input = vi.fn(async () => undefined)
  const stream = vi.fn((_request: any, item: typeof onItem) => { onItem = item; return stop })
  const launch = vi.fn(() => { throw new Error('input control must not launch') })
  const resize = vi.fn(() => { throw new Error('input control must not resize') })
  const close = vi.fn(() => { throw new Error('input control must not close') })
  const control = nativeInputControlState({ transport: { list, stream, input, launch, resize, close }, row })
  expect(Object.keys(control).sort()).toEqual(['dispose', 'getSnapshot', 'input', 'readOutput', 'refresh', 'resumeInput', 'subscribe'])
  expect(Object.isFrozen(control)).toBe(true)
  expect(control.getSnapshot().phase).toBe('idle')
  await control.refresh()
  expect(list).toHaveBeenCalledWith({ sessionId: 'session-a' })
  expect(stream.mock.calls[0][0]).toEqual({ sessionId: 'session-a', id: 'terminal-a' })
  onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })
  await vi.waitFor(() => expect(control.getSnapshot().phase).toBe('running'))
  onItem({ type: 'chunk', id: 'terminal-a', b64: Buffer.from('controlled-live-output').toString('base64') })
  await vi.waitFor(() => expect(control.getSnapshot().text).toContain('controlled-live-output'))
  const snapshot = control.getSnapshot()
  expect(control.readOutput(snapshot.renderEpoch, null)).toMatchObject({ text: expect.stringContaining('controlled-live-output') })
  await control.input('typed into A\r')
  expect(input).toHaveBeenCalledTimes(1)
  expect(input).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-a', text: 'typed into A\r' })
  expect(control.getSnapshot().inputPaused).toBe(false)
  for (const action of [launch, resize, close]) expect(action).not.toHaveBeenCalled()
  control.dispose()
  control.dispose()
  expect(stop).toHaveBeenCalledTimes(1)
  const afterDispose = control.getSnapshot()
  await control.input('late input')
  expect(await control.resumeInput()).toBe(false)
  await control.refresh()
  expect(input).toHaveBeenCalledTimes(1)
  expect(list).toHaveBeenCalledTimes(1)
  expect(stream).toHaveBeenCalledTimes(1)
  expect(control.getSnapshot()).toBe(afterDispose)
  expect(control.readOutput(afterDispose.renderEpoch, null)).toBeUndefined()
  for (const action of [launch, resize, close]) expect(action).not.toHaveBeenCalled()
})

it('pauses a failed write until an explicit same-ID Host check, and never pins to a replacement ID', async () => {
  let onItem!: (item: any) => void
  const list = vi.fn(async () => [row])
  const input = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('write denied')).mockResolvedValue(undefined)
  const stream = vi.fn((_request: any, item: typeof onItem) => { onItem = item; return vi.fn() })
  const control = nativeInputControlState({ transport: { list, stream, input }, row })
  await control.refresh()
  onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })
  await vi.waitFor(() => expect(control.getSnapshot().phase).toBe('running'))
  await control.input('first denied')
  expect(control.getSnapshot()).toMatchObject({ inputPaused: true, inputError: 'write denied' })
  await control.input('must not be sent while paused')
  expect(input).toHaveBeenCalledTimes(1)
  expect(await control.resumeInput()).toBe(true)
  expect(control.getSnapshot().inputPaused).toBe(false)
  expect(list).toHaveBeenLastCalledWith({ sessionId: 'session-a' })
  await control.input('after confirmed running')
  expect(input).toHaveBeenCalledTimes(2)
  expect(input).toHaveBeenLastCalledWith({ sessionId: 'session-a', id: 'terminal-a', text: 'after confirmed running' })
  control.dispose()

  const replacement = { ...row, id: 'terminal-new', terminalId: 'terminal-new', pid: 5200 }
  const replacedList = vi.fn(async () => [replacement])
  const replacedStream = vi.fn(() => vi.fn())
  const replacedInput = vi.fn(async () => undefined)
  const stale = nativeInputControlState({ transport: { list: replacedList, stream: replacedStream, input: replacedInput }, row })
  await stale.refresh()
  await stale.input('must not send to replacement')
  expect(replacedList).toHaveBeenCalledWith({ sessionId: 'session-a' })
  expect(replacedStream).not.toHaveBeenCalled()
  expect(replacedInput).not.toHaveBeenCalled()
  expect(stale.getSnapshot()).toMatchObject({ phase: 'idle', text: '' })
  stale.dispose()
})

it('requires input and owner-bound list/stream capability before touching transport', () => {
  const list = vi.fn(async () => [])
  const stream = vi.fn(() => vi.fn())
  const input = vi.fn(async () => undefined)
  for (const missing of ['list', 'stream', 'input'] as const) {
    const transport: any = { list, stream, input }
    delete transport[missing]
    expect(() => nativeInputControlState({ transport, row })).toThrow('接管输入缺少清单、输出流或输入能力')
  }
  for (const bad of [{ ...row, id: 'terminal-other' }, { ...row, sessionId: '' }, { ...row, terminalId: '' }]) {
    expect(() => nativeInputControlState({ transport: { list, stream, input }, row: bad })).toThrow('接管输入需要已归属的原始终端标识')
  }
  for (const action of [list, stream, input]) expect(action).not.toHaveBeenCalled()
})
