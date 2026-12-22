import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { NativeTerminalManager as Manager } from '../src/terminal-manager.ts'

const request = { preset: 'codex' as const, cwd: process.cwd(), cols: 80, rows: 24 }

function fixture(releaseExited?: () => Promise<void>) {
  const emitter = new EventEmitter()
  let resolveTerminate!: () => void
  let rejectTerminate!: (error: Error) => void
  let terminateStarted!: () => void
  const started = new Promise<void>(resolve => { terminateStarted = resolve })
  const termination = new Promise<void>((resolve, reject) => { resolveTerminate = resolve; rejectTerminate = reject })
  const pty = Object.assign(emitter, {
    pid: 7777, process: { pid: 7777 }, write() {}, resize() {}, kill() {},
    onData() { return emitter },
    onExit(listener: (event: { exitCode: number }) => void) {
      emitter.on('exit', listener)
      return { dispose() { emitter.off('exit', listener) } }
    },
  })
  let calls = 0
  const adapter = {
    spawn() { return pty },
    async terminate() { calls++; terminateStarted(); await termination },
  }
  const m = new Manager(adapter, {
    env: { PATH: process.env.PATH ?? '' }, codexPath: process.execPath, graceMs: 100,
    ...(releaseExited ? { releaseExited } : {}),
  })
  return {
    m, emitter, started, resolveTerminate, rejectTerminate: (error: Error) => rejectTerminate(error),
    terminateCalls: () => calls,
  }
}

describe('native exit observed during a termination attempt', () => {
  it('defers notification until the confirmed attempt settles, then delivers it exactly once', async () => {
    const { m, emitter, started, resolveTerminate } = fixture()
    const row = await m.createSession(request)
    const exits: Array<{ type: string; exitCode: number | null }> = []
    m.subscribe(row.id, event => { if (event.type === 'exit') exits.push(event) })
    const closing = m.closeSession(row.id)
    await started
    emitter.emit('exit', { exitCode: 7 })
    expect(exits).toEqual([])
    expect(m.getSession(row.id)).toMatchObject({ status: 'exited', exitCode: 7 })
    resolveTerminate()
    await closing
    expect(exits).toEqual([{ type: 'exit', exitCode: 7 }])
    expect(m.getSession(row.id)).toBeUndefined()
    emitter.emit('exit', { exitCode: 99 })
    expect(exits).toHaveLength(1)
  })

  it('delivers the deferred exit once when termination rejects and then verifies without another kill', async () => {
    const release = vi.fn(async () => {})
    const { m, emitter, started, rejectTerminate, terminateCalls } = fixture(release)
    const row = await m.createSession(request)
    const exits: Array<{ type: string; exitCode: number | null }> = []
    m.subscribe(row.id, event => { if (event.type === 'exit') exits.push(event) })
    const closing = m.closeSession(row.id)
    const outcome = closing.then(() => null, error => error)
    const joinedVerify = m.releaseExited(row.id).then(() => null, error => error)
    await started
    emitter.emit('exit', { exitCode: 9 })
    expect(exits).toEqual([])
    rejectTerminate(new Error('adapter did not confirm'))
    expect(await outcome).toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
    expect(await joinedVerify).toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
    expect(exits).toEqual([{ type: 'exit', exitCode: 9 }])
    expect(m.getSession(row.id)).toMatchObject({ status: 'exited', exitCode: 9 })
    expect(m.hasCleanupFailure()).toBe(true)
    expect(terminateCalls()).toBe(1)
    expect(release).not.toHaveBeenCalled()
    await expect(m.closeSession(row.id)).resolves.toBe(9)
    expect(release).toHaveBeenCalledTimes(1)
    expect(m.getSession(row.id)).toBeUndefined()
    emitter.emit('exit', { exitCode: 42 })
    expect(exits).toHaveLength(1)
    await expect(m.releaseExited(row.id)).rejects.toThrow('终端会话不存在')
  })
})
