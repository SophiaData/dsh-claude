import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { isProcessPresent, trackedProcessIds, waitProcessesAbsent } from '../src/session-lifecycle.ts'
import { NativeTerminalManager as Manager } from '../src/terminal-manager.ts'
import type { PtyAdapter } from '../src/terminal-manager.ts'

const request = { preset: 'codex' as const, cwd: process.cwd(), cols: 80, rows: 24 }

function fixture(options: { terminate?: PtyAdapter['terminate']; release?: (id: string, pid: number) => Promise<void> }) {
  const emitter = new EventEmitter()
  const pty = Object.assign(emitter, {
    pid: 9101, process: { pid: 9102 }, write() {}, resize() {}, kill() {},
    onData(listener: (data: string) => void) { emitter.on('data', listener); return { dispose() { emitter.off('data', listener) } } },
    onExit(listener: (event: { exitCode: number }) => void) { emitter.on('exit', listener); return { dispose() { emitter.off('exit', listener) } } },
  })
  const terminate = vi.fn(options.terminate ?? (async () => {}))
  const release = vi.fn(options.release ?? (async () => {}))
  const manager = new Manager({ spawn: () => pty, terminate }, {
    env: { PATH: process.env.PATH ?? '' }, codexPath: process.execPath, graceMs: 10,
    releaseExited: release,
  })
  return { manager, emitter, terminate, release }
}

describe('cleanup retries and separate terminal notifications', () => {
  it('only confirms a failed termination through verification and never repeats kill', async () => {
    const h = fixture({ terminate: async () => { throw new Error('terminate timed out') } })
    h.release.mockRejectedValueOnce(new Error('not yet absent')).mockResolvedValueOnce(undefined)
    try {
      const row = await h.manager.createSession(request)
      const events: Array<{ type: string; exitCode?: number | null }> = []
      h.manager.subscribe(row.id, event => { if (event.type !== 'output') events.push(event) })
      await expect(h.manager.closeSession(row.id)).rejects.toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      expect(h.terminate).toHaveBeenCalledTimes(1)
      expect(h.release).not.toHaveBeenCalled()
      expect(h.manager.getSession(row.id)?.status).toBe('cleaning')
      await expect(h.manager.closeSession(row.id)).rejects.toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      expect(h.release).toHaveBeenCalledTimes(1)
      expect(h.manager.getSession(row.id)?.status).toBe('cleaning')
      await expect(h.manager.closeSession(row.id)).resolves.toBeNull()
      expect(h.terminate).toHaveBeenCalledTimes(1)
      expect(h.release).toHaveBeenCalledTimes(2)
      expect(h.manager.getSession(row.id)).toBeUndefined()
      expect(events).toEqual([{ type: 'closed', exitCode: null }])
      h.emitter.emit('exit', { exitCode: 12 })
      expect(events).toEqual([{ type: 'closed', exitCode: null }])
    } finally { await h.manager.dispose().catch(() => {}) }
  })

  it('shares concurrent verification and returns the final native exit code to every close caller', async () => {
    let finish!: () => void
    const h = fixture({ release: () => new Promise<void>(resolve => { finish = resolve }) })
    try {
      const row = await h.manager.createSession(request)
      const events: unknown[] = []
      h.manager.subscribe(row.id, event => { if (event.type !== 'output') events.push(event) })
      h.emitter.emit('exit', { exitCode: 7 })
      expect(events).toEqual([{ type: 'exit', exitCode: 7 }])
      const verified = h.manager.releaseExited(row.id)
      const closed = h.manager.closeSession(row.id)
      expect(h.release).toHaveBeenCalledTimes(1)
      expect(h.terminate).not.toHaveBeenCalled()
      expect(h.manager.getSession(row.id)).toMatchObject({ status: 'exited', exitCode: 7 })
      finish()
      await expect(Promise.all([verified, closed])).resolves.toEqual([7, 7])
      expect(h.manager.getSession(row.id)).toBeUndefined()
      expect(events).toEqual([{ type: 'exit', exitCode: 7 }])
    } finally { await h.manager.dispose().catch(() => {}) }
  })

  it('retains a non-zero native exit after verification fails and returns it on a later verification', async () => {
    const h = fixture({ release: async () => {} })
    h.release.mockRejectedValueOnce(new Error('still present')).mockResolvedValueOnce(undefined)
    try {
      const row = await h.manager.createSession(request)
      h.emitter.emit('exit', { exitCode: 7 })
      await expect(h.manager.releaseExited(row.id)).rejects.toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      expect(h.manager.getSession(row.id)).toMatchObject({ status: 'exited', exitCode: 7 })
      expect(h.manager.hasCleanupFailure()).toBe(true)
      await expect(h.manager.closeSession(row.id)).resolves.toBe(7)
      expect(h.terminate).not.toHaveBeenCalled()
      expect(h.release).toHaveBeenCalledTimes(2)
      expect(h.manager.getSession(row.id)).toBeUndefined()
    } finally { await h.manager.dispose().catch(() => {}) }
  })
})

describe('OS presence classification', () => {
  const failure = (code: string) => Object.assign(new Error(code), { code })
  it('treats only ESRCH as absent and EPERM as a still-present process', () => {
    expect(isProcessPresent(9103, () => undefined)).toBe(true)
    expect(isProcessPresent(9103, () => { throw failure('ESRCH') })).toBe(false)
    expect(isProcessPresent(9103, () => { throw failure('EPERM') })).toBe(true)
    expect(() => isProcessPresent(9103, () => { throw failure('EUNKNOWN') })).toThrow('无法确认原生进程是否已退出')
  })
  it('never confirms absence on an unknown error and checks all owned public IDs', async () => {
    await expect(waitProcessesAbsent([9104], 20, () => { throw failure('ESRCH') })).resolves.toBeUndefined()
    await expect(waitProcessesAbsent([9104], 5, () => { throw failure('EUNKNOWN') })).rejects.toThrow('无法确认原生进程是否已退出')
    await expect(waitProcessesAbsent([9104], 5, () => { throw failure('EPERM') })).rejects.toThrow('尚未确认退出')
    expect(trackedProcessIds({ pid: 9101, process: { pid: 9102 } }, 9103)).toEqual([9103, 9101, 9102])
  })
})
