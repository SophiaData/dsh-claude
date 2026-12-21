import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { Context, Service } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { NativeTerminalService } from '../src/terminal-service.ts'

class AgentDirectory extends Service {
  static inject: string[] = []
  store = new Map<string, any>()
  constructor(ctx: any) { super(ctx, 'agents') }
  get(id: string) { return this.store.get(id) }
}

const request = { sessionId: 'session-a', preset: 'codex' as const, cols: 80, rows: 24 }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

async function harness(firstSubscriptionFails: boolean, terminateError?: Error) {
  const ptys: any[] = []
  let spawns = 0, terminations = 0
  const backend = {
    spawn() {
      spawns++
      const emitter = new EventEmitter()
      const pty = Object.assign(emitter, {
        pid: 5000 + spawns, process: { pid: 5000 + spawns }, kill() {}, write() {}, resize() {},
        onData(listener: any) {
          emitter.on('data', listener)
          return { dispose() { emitter.off('data', listener) } }
        },
        onExit(listener: any) {
          emitter.on('exit', listener)
          if (firstSubscriptionFails && spawns === 1) throw new Error('native exit subscription failed')
          return { dispose() { emitter.off('exit', listener) } }
        },
      })
      ptys.push(pty)
      return pty
    },
    async terminate() {
      terminations++
      if (terminateError) throw terminateError
    },
  }
  const root = new Context()
  await root.plugin(TypertRegistry)
  await root.plugin(AgentDirectory)
  const releaseExited = vi.fn(async () => {})
  await root.plugin(NativeTerminalService, {
    backend, releaseExited, env: { PATH: process.env.PATH ?? '' }, codexPath: process.execPath, graceMs: 100,
  } as any)
  const service = root.get('nativeTerminals') as NativeTerminalService
  const appended: Array<{ type: string; data: unknown }> = []
  const agent = {
    id: request.sessionId,
    session: { header: { cwd: process.cwd() }, append(type: string, data: unknown) { appended.push({ type, data }); return { seq: appended.length } } },
  }
  ;(root.get('agents') as AgentDirectory).store.set(agent.id, agent)
  return {
    root, service, agent, appended, ptys, releaseExited,
    spawns: () => spawns, terminations: () => terminations,
  }
}

describe('native terminal service creation ownership', () => {
  it('keeps an exit-subscription failure addressable and blocks another spawn until confirmed close', async () => {
    const h = await harness(true)
    try {
      const first = h.service.launch(request)
      const overlapping = h.service.launch(request).then(() => null, failed => failed)
      const error = await first.then(() => null, failed => failed)
      expect(await overlapping).toMatchObject({ message: '该会话的终端正在启动，请等待当前请求结果' })
      expect(error).toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      const failedId = error.terminalId
      expect(typeof failedId).toBe('string')
      expect(h.appended).toEqual([])
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([
        expect.objectContaining({ id: failedId, terminalId: failedId, sessionId: request.sessionId, status: 'cleaning' }),
      ])
      await expect(h.service.input({ sessionId: request.sessionId, id: failedId, text: 'x' })).rejects.toThrow('终端正在清理')
      await expect(h.service.launch(request)).rejects.toThrow('已关联一个原生终端')
      expect(h.spawns()).toBe(1)
      await expect(h.service.close({ sessionId: request.sessionId, id: failedId })).resolves.toEqual({ exitCode: null })
      expect(h.terminations()).toBe(1)
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([])
      expect(h.releaseExited).not.toHaveBeenCalled()

      const second = await h.service.launch(request)
      expect(second.terminal).toMatchObject({ sessionId: request.sessionId, status: 'running' })
      expect(h.spawns()).toBe(2)
      await expect(h.service.close({ sessionId: request.sessionId, id: second.terminal.id })).resolves.toEqual({ exitCode: null })
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([])
      await expect(h.root.fiber.dispose()).resolves.toBeUndefined()
    } finally {
      await h.root.fiber.dispose()
    }
  })

  it('retains the owner after a failed close and recovers through native exit confirmation', async () => {
    const h = await harness(true, new Error('termination not confirmed'))
    try {
      const error = await h.service.launch(request).then(() => null, failed => failed)
      const id = error.terminalId
      expect(typeof id).toBe('string')
      await expect(h.service.close({ sessionId: request.sessionId, id })).rejects.toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([
        expect.objectContaining({ id, status: 'cleaning' }),
      ])
      await expect(h.service.close({ sessionId: request.sessionId, id })).rejects.toMatchObject({ code: 'TERMINAL_CLEANUP_UNCONFIRMED' })
      expect(h.terminations()).toBe(1)
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([
        expect.objectContaining({ id, status: 'cleaning' }),
      ])
      h.ptys[0].emit('exit', { exitCode: 5 })
      await tick()
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([
        expect.objectContaining({ id, status: 'exited', exitCode: 5 }),
      ])
      await expect(h.service.close({ sessionId: request.sessionId, id })).resolves.toEqual({ exitCode: 5 })
      expect(h.releaseExited).toHaveBeenCalledTimes(1)
      expect(h.service.list({ sessionId: request.sessionId })).toEqual([])
      expect(h.spawns()).toBe(1)
    } finally {
      await h.root.fiber.dispose().catch(() => {})
    }
  })
})
