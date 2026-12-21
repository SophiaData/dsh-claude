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
})
