import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { nativeClientContribution, nativePanelTransport } from '../src/client-remote.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const remoteWith = (stream: any) => ({
  list: async () => ({ ok: true, value: [] }),
  launch: async () => ({ ok: true, value: null }),
  input: async () => ({ ok: true, value: undefined }),
  resize: async () => ({ ok: true, value: undefined }),
  close: async () => ({ ok: true, value: { exitCode: 0 } }),
  stream: () => stream,
})

describe('native CLIENT stream lifetime', () => {
  it('declares strict request codecs for the real ClientRemote', () => {
    for (const descriptor of nativeClientContribution(z).descriptors) {
      for (const parameter of descriptor.parameters) {
        expect(parameter.codec).toMatchObject({ mode: 'strict' })
        expect(parameter.strictCodec).toMatchObject({ mode: 'strict' })
      }
    }
  })

  it('decodes results strictly instead of accepting an empty success value', () => {
    const descriptors = nativeClientContribution(z).descriptors
    for (const descriptor of descriptors) {
      expect(descriptor.result.mode).toBe('strict')
      expect(descriptor.result.decode).toBeTypeOf('function')
    }
    const close = descriptors.find(descriptor => descriptor.method === 'close')!
    expect(close.result.decode!({ exitCode: null })).toEqual({ exitCode: null })
    expect(() => close.result.decode!({})).toThrow()
    expect(() => close.result.decode!({ exitCode: 'zero' })).toThrow()
    const stream = descriptors.find(descriptor => descriptor.method === 'stream')!
    expect(stream.result.decode!({ type: 'closed', id: 'terminal-a', exitCode: 7 })).toEqual({ type: 'closed', id: 'terminal-a', exitCode: 7 })
    expect(stream.result.decode!({ type: 'unconfirmed', id: 'terminal-a', message: '回收未确认' })).toEqual({ type: 'unconfirmed', id: 'terminal-a', message: '回收未确认' })
    expect(() => stream.result.decode!({ type: 'unconfirmed', id: 'terminal-a' })).toThrow()
    expect(() => stream.result.decode!({ type: 'exit', id: 'terminal-a', exitCode: 7, unexpected: true })).toThrow()
  })

  it('rejects a malformed unary success in a transport not decoded by the SDK', async () => {
    const remote = remoteWith(null)
    remote.close = async () => ({ ok: true, value: {} })
    await expect(nativePanelTransport(remote).close({})).rejects.toThrow('终端RPC返回了无效结果')
  })

  it('decodes authorized global inventory rows with their session identity', () => {
    const list = nativeClientContribution(z).descriptors.find(descriptor => descriptor.method === 'list')!
    const row = { id: 'terminal-b', preset: 'codex', cwd: 'C:\\work', cols: 80, rows: 24,
      pid: 4200, status: 'cleaning', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z',
      terminalId: 'terminal-b', sessionId: 'session-b' }
    expect(list.result.decode!([row])).toEqual([row])
    expect(() => list.result.decode!([{ ...row, sessionId: 7 }])).toThrow()
    expect(() => list.result.decode!([{ ...row, inventedOwner: 'session-c' }])).toThrow()
  })

  it('forwards the existing resize request and requires an undefined success value', async () => {
    const remote = remoteWith(null)
    const reply = vi.fn(async () => ({ ok: true, value: undefined }))
    remote.resize = reply
    const request = { sessionId: 'session-a', id: 'terminal-a', cols: 80, rows: 24 }
    await expect(nativePanelTransport(remote).resize(request)).resolves.toBeUndefined()
    expect(reply).toHaveBeenCalledWith(request)
    remote.resize = async () => ({ ok: true, value: {} })
    await expect(nativePanelTransport(remote).resize(request)).rejects.toThrow('终端RPC返回了无效结果')
  })

  it('closes the iterator that owns the subscription, not a missing handle-level return', async () => {
    let releaseReturn!: (value: IteratorResult<any>) => void
    const returned = new Promise<IteratorResult<any>>(resolve => { releaseReturn = resolve })
    let wakeNext!: (value: IteratorResult<any>) => void
    let returnCalls = 0
    const iterator = {
      next: () => new Promise<IteratorResult<any>>(resolve => { wakeNext = resolve }),
      return: () => { returnCalls++; return returned },
    }
    // SDK ClientStreamHandle exposes dispose(): void and return only on its
    // iterator. A handle-level stream.return is not the consumed iterator.
    const handle = { [Symbol.asyncIterator]: () => iterator, dispose: vi.fn() }
    const failures: unknown[] = [], seen: unknown[] = []
    let stop: (() => void) | undefined
    stop = nativePanelTransport(remoteWith(handle)).stream({}, value => {
      seen.push(value)
      stop?.()
    }, error => failures.push(error))
    wakeNext({ done: false, value: 'first' })
    await vi.waitFor(() => expect(returnCalls).toBe(1))
    expect(seen).toEqual(['first'])
    releaseReturn({ done: true, value: undefined })
    await tick()
    expect(failures).toEqual([])
  })

  it('does not report an unconfirmed EOF after the caller cancels', async () => {
    let complete!: (value: IteratorResult<any>) => void
    const iterator = {
      next: () => new Promise<IteratorResult<any>>(resolve => { complete = resolve }),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
    }
    const handle = { [Symbol.asyncIterator]: () => iterator }
    const failures: unknown[] = []
    const stop = nativePanelTransport(remoteWith(handle)).stream({}, () => {}, error => failures.push(error))
    stop()
    complete({ done: true, value: undefined })
    await tick()
    expect(failures).toEqual([])
    expect(iterator.return).toHaveBeenCalledTimes(1)
  })

  it('still reports natural EOF without a confirmed exit', async () => {
    const iterator = {
      next: async () => ({ done: true as const, value: undefined }),
      return: vi.fn(async () => ({ done: true as const, value: undefined })),
    }
    const failures: unknown[] = []
    nativePanelTransport(remoteWith({ [Symbol.asyncIterator]: () => iterator })).stream({}, () => {}, error => failures.push(error))
    await tick()
    expect(failures).toHaveLength(1)
    expect(String(failures[0])).toContain('终端流已结束，未能确认退出或回收')
    expect(iterator.return).not.toHaveBeenCalled()
  })

  it('accepts EOF after a terminal frame confirms exit or cleanup', async () => {
    for (const item of [
      { type: 'exit', id: 'terminal-a', exitCode: 7 },
      { type: 'closed', id: 'terminal-a', exitCode: null },
    ]) {
      let step = 0
      const iterator = {
        next: async () => ++step === 1 ? { done: false as const, value: item } : { done: true as const, value: undefined },
        return: vi.fn(async () => ({ done: true as const, value: undefined })),
      }
      const failures: unknown[] = [], seen: unknown[] = []
      nativePanelTransport(remoteWith({ [Symbol.asyncIterator]: () => iterator })).stream({}, value => {
        seen.push(value)
        return true
      }, error => failures.push(error))
      await vi.waitFor(() => expect(seen).toEqual([item]))
      await tick()
      expect(failures).toEqual([])
      expect(iterator.return).toHaveBeenCalledTimes(1)
    }
  })
})
