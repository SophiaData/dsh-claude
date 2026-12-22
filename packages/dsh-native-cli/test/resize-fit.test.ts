import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'

type Item = (item: unknown) => boolean
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}
const row = {
  id: 'terminal-a', status: 'running', exitCode: null, cols: 100, rows: 28,
  preset: 'claude', cwd: 'C:\\work', pid: 4100, startedAt: '2026-12-22T00:00:00.000Z', sessionId: 'session-a',
}

async function runningPanel(resize: (request: any) => Promise<unknown> = async () => undefined) {
  let onItem!: Item
  const transport = {
    list: vi.fn(async (): Promise<any[]> => []),
    launch: vi.fn(async () => ({ sessionId: 'session-a', terminal: { ...row } })),
    input: vi.fn(async () => undefined), resize: vi.fn(resize),
    close: vi.fn(async () => ({ exitCode: 0 })),
    stream: vi.fn((_request: unknown, listener: Item) => { onItem = listener; return vi.fn() }),
  }
  const panel = nativePanelState({ transport, sessionId: 'session-a' })
  await panel.launch('claude')
  expect(onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })).toBe(false)
  return { panel, transport, onItem }
}

describe('native panel PTY size confirmation', () => {
  it('sends resize only for the ready running terminal and publishes only the acknowledged size', async () => {
    const { panel, transport, onItem } = await runningPanel()
    try {
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', cols: 100, rows: 28, resizeError: null })
      await expect(panel.resize(80, 24)).resolves.toBe(true)
      expect(transport.resize).toHaveBeenCalledWith({ sessionId: 'session-a', id: 'terminal-a', cols: 80, rows: 24 })
      expect(panel.getSnapshot()).toMatchObject({ cols: 80, rows: 24, resizeError: null })
      await expect(panel.resize(80, 24)).resolves.toBe(true)
      // The local snapshot is not authoritative for a peer's later resize.
      // An explicit repeat reaches the Host so the same grid can be restored.
      expect(transport.resize).toHaveBeenCalledTimes(2)
      for (const [cols, rows] of [[1,24],[1001,24],[80,0],[80,501],[80.5,24]]) {
        await expect(panel.resize(cols as number, rows as number)).rejects.toThrow('终端尺寸无效')
      }
      expect(transport.resize).toHaveBeenCalledTimes(2)
      expect(onItem({ type: 'exit', id: 'terminal-a', exitCode: 7 })).toBe(true)
      await expect(panel.resize(90, 30)).resolves.toBe(false)
      expect(transport.resize).toHaveBeenCalledTimes(2)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'exited', exitCode: 7, resizeError: null })
    } finally { panel.dispose() }
  })

  it('serializes rapid size changes and a failure drops the old queued sizes', async () => {
    const first = deferred<undefined>()
    let release = true
    const resize = vi.fn((_request: any) => release ? first.promise : Promise.resolve())
    const { panel, transport } = await runningPanel(resize)
    try {
      const a = panel.resize(80, 24)
      const b = panel.resize(90, 30)
      const back = panel.resize(100, 28)
      expect(transport.resize.mock.calls.map(call => [call[0].cols, call[0].rows])).toEqual([[80,24]])
      expect(panel.getSnapshot()).toMatchObject({ cols: 100, rows: 28 })
      first.resolve(undefined)
      await expect(a).resolves.toBe(true)
      await expect(b).resolves.toBe(true)
      await expect(back).resolves.toBe(true)
      expect(transport.resize.mock.calls.map(call => [call[0].cols, call[0].rows])).toEqual([[80,24],[90,30],[100,28]])
      expect(panel.getSnapshot()).toMatchObject({ cols: 100, rows: 28, resizeError: null })
    } finally { panel.dispose() }

    release = true
    const rejected = vi.fn()
      .mockRejectedValueOnce(new Error('resize denied'))
      .mockResolvedValue(undefined)
    const failed = await runningPanel(rejected)
    try {
      const a = failed.panel.resize(80, 24)
      const queued = failed.panel.resize(90, 30)
      await expect(a).resolves.toBe(false)
      await expect(queued).resolves.toBe(false)
      expect(rejected).toHaveBeenCalledTimes(1)
      expect(failed.panel.getSnapshot()).toMatchObject({ phase: 'running', cols: 100, rows: 28, resizeError: 'resize denied', error: null })
      await expect(failed.panel.resize(90, 30)).resolves.toBe(true)
      expect(rejected).toHaveBeenCalledTimes(2)
      expect(failed.panel.getSnapshot()).toMatchObject({ cols: 90, rows: 30, resizeError: null })
    } finally { failed.panel.dispose() }
  })

  it('does not let a pending old resize block or overwrite the terminal attached by refresh', async () => {
    const old = deferred<undefined>()
    const resize = vi.fn((request: any) => request.id === 'terminal-a' ? old.promise : Promise.resolve())
    const { panel, transport, onItem } = await runningPanel(resize)
    try {
      const stale = panel.resize(80, 24)
      expect(resize).toHaveBeenCalledTimes(1)
      expect(onItem({ type: 'closed', id: 'terminal-a', exitCode: 0 })).toBe(true)
      transport.list.mockResolvedValueOnce([{ ...row, id: 'terminal-b', cols: 120, rows: 40 }])
      await panel.refresh()
      const replacement = transport.stream.mock.calls[1][1] as Item
      expect(replacement({ type: 'ready', id: 'terminal-b', snapshotBytes: 0 })).toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', cols: 120, rows: 40 })
      const fresh = panel.resize(70, 20)
      await expect(Promise.race([
        fresh.then(value => value),
        new Promise<boolean | null>(resolve => setTimeout(() => resolve(null), 150)),
      ])).resolves.toBe(true)
      expect(resize).toHaveBeenCalledTimes(2)
      expect(resize.mock.calls[1][0]).toMatchObject({ sessionId: 'session-a', id: 'terminal-b', cols: 70, rows: 20 })
      old.reject(new Error('old resize failed'))
      await expect(stale).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', cols: 70, rows: 20, resizeError: null, error: null })
    } finally { panel.dispose() }
  })

  it('clears a resize failure and invalidates its pending requests on an invalid stream frame', async () => {
    const pending = deferred<undefined>()
    const resize = vi.fn()
      .mockRejectedValueOnce(new Error('resize denied'))
      .mockReturnValueOnce(pending.promise)
    const { panel, transport, onItem } = await runningPanel(resize)
    try {
      await expect(panel.resize(80, 24)).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'running', resizeError: 'resize denied' })
      const queued = panel.resize(90, 30)
      expect(transport.resize).toHaveBeenCalledTimes(2)
      expect(onItem({ type: 'ready', id: 'terminal-a', snapshotBytes: 0 })).toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'unknown', resizeError: null, error: '终端流重复发送就绪快照' })
      pending.resolve(undefined)
      await expect(queued).resolves.toBe(false)
      expect(panel.getSnapshot()).toMatchObject({ phase: 'unknown', cols: 100, rows: 28, resizeError: null })
    } finally { panel.dispose() }
  })
})
