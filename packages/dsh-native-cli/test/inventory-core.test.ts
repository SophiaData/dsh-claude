import { expect, it, vi } from 'vitest'
import { nativeInventoryState } from '../src/inventory-core.js'

const row = (id: string, sessionId: string, preset = 'codex') => ({
  id, terminalId: id, sessionId, preset, cwd: `C:\\work\\${sessionId}`, pid: 4200,
  cols: 80, rows: 24, status: 'running', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z',
})

it('lets only the latest inventory refresh publish, ignores its predecessor and preserves rows on a failed refresh', async () => {
  const replies: Array<{ resolve: (value: any) => void; reject: (error: Error) => void }> = []
  const list = vi.fn(() => new Promise((resolve, reject) => { replies.push({ resolve, reject }) }))
  const inventory = nativeInventoryState({ list })
  const listener = vi.fn()
  const stop = inventory.subscribe(listener)
  const initial = inventory.getSnapshot()
  expect(initial).toMatchObject({ rows: [], loaded: false, loading: false, error: null, revision: 0 })
  expect(Object.isFrozen(initial)).toBe(true)
  expect(Object.isFrozen(initial.rows)).toBe(true)

  const first = inventory.refresh()
  await Promise.resolve()
  expect(list).toHaveBeenCalledTimes(1)
  const second = inventory.refresh()
  await Promise.resolve()
  expect(list).toHaveBeenCalledTimes(2)
  expect(list.mock.calls).toEqual([[{}], [{}]])
  expect(inventory.getSnapshot()).toMatchObject({ loading: true, loaded: false, error: null })
  expect(inventory.getSnapshot().rows).toBe(initial.rows)
  const rows = [row('terminal-a', 'session-a'), row('terminal-b', 'session-b')]
  replies[0].resolve([row('stale-terminal', 'stale-session')])
  await expect(first).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ rows: [], loaded: false, loading: true, error: null })
  replies[1].resolve(rows)
  await expect(second).resolves.toBe(true)
  expect(inventory.getSnapshot()).toMatchObject({ rows, loaded: true, loading: false, error: null })
  expect(inventory.getSnapshot().rows).not.toBe(rows)
  expect(inventory.getSnapshot().revision).toBeGreaterThan(initial.revision)
  expect(listener).toHaveBeenCalled()

  const third = inventory.refresh()
  expect(inventory.getSnapshot()).toMatchObject({ rows, loading: true, loaded: true, error: null })
  await Promise.resolve()
  replies[2].reject(new Error('remote access denied'))
  await expect(third).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ rows, loaded: true, loading: false, error: 'remote access denied' })

  const fourth = inventory.refresh()
  expect(inventory.getSnapshot()).toMatchObject({ rows, loading: true, error: null })
  await Promise.resolve()
  replies[3].resolve([row('terminal-b', 'session-b')])
  await expect(fourth).resolves.toBe(true)
  expect(inventory.getSnapshot()).toMatchObject({ rows: [row('terminal-b', 'session-b')], loaded: true, error: null })
  stop()
})

it('does not let an older successful reply recover a newer failed refresh', async () => {
  const replies: Array<{ resolve: (value: any) => void; reject: (error: Error) => void }> = []
  const list = vi.fn(() => new Promise((resolve, reject) => { replies.push({ resolve, reject }) }))
  const inventory = nativeInventoryState({ list })
  const older = inventory.refresh()
  await Promise.resolve()
  expect(list).toHaveBeenCalledTimes(1)
  const newer = inventory.refresh()
  await Promise.resolve()
  expect(list).toHaveBeenCalledTimes(2)
  replies[1].reject(new Error('access revoked'))
  await expect(newer).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ rows: [], loading: false, error: 'access revoked' })
  replies[0].resolve([row('terminal-old', 'session-old')])
  await expect(older).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ rows: [], loading: false, error: 'access revoked' })
})

it('rejects non-inventory rows without dropping a previous snapshot and has no control operations', async () => {
  const inventory = nativeInventoryState({ list: vi.fn(async () => [{ ...row('terminal-a', 'session-a'), terminalId: 'terminal-other' }]) })
  expect(Object.keys(inventory).sort()).toEqual(['dispose', 'getSnapshot', 'refresh', 'subscribe'])
  await expect(inventory.refresh()).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ rows: [], loaded: false, loading: false, error: '终端清单响应无效' })
  const missing = nativeInventoryState({ list: vi.fn(async () => [{ ...row('terminal-a', 'session-a'), sessionId: undefined }]) })
  await expect(missing.refresh()).resolves.toBe(false)
  expect(missing.getSnapshot().error).toBe('终端清单响应无效')
  const blankId = nativeInventoryState({ list: vi.fn(async () => [{ ...row('terminal-a', 'session-a'), id: '', terminalId: '' }]) })
  await expect(blankId.refresh()).resolves.toBe(false)
  expect(blankId.getSnapshot()).toMatchObject({ rows: [], error: '终端清单响应无效' })
})

it('ignores a late list result after disposal and revokes subscriptions', async () => {
  let resolve!: (value: any) => void
  const list = vi.fn(() => new Promise(r => { resolve = r }))
  const inventory = nativeInventoryState({ list })
  const listener = vi.fn()
  inventory.subscribe(listener)
  const pending = inventory.refresh()
  listener.mockClear()
  await Promise.resolve()
  inventory.dispose()
  inventory.dispose()
  resolve([row('terminal-a', 'session-a')])
  await expect(pending).resolves.toBe(false)
  expect(list).toHaveBeenCalledTimes(1)
  expect(listener).not.toHaveBeenCalled()
  await expect(inventory.refresh()).resolves.toBe(false)
  expect(list).toHaveBeenCalledTimes(1)
  inventory.subscribe(listener)()
  expect(listener).not.toHaveBeenCalled()
})

it('releases a refresh whose transport throws synchronously so a later refresh can run', async () => {
  const list = vi.fn(() => { throw new Error('sync transport failure') })
  const inventory = nativeInventoryState({ list })
  await expect(inventory.refresh()).resolves.toBe(false)
  expect(inventory.getSnapshot()).toMatchObject({ loading: false, error: 'sync transport failure' })
  await expect(inventory.refresh()).resolves.toBe(false)
  expect(list).toHaveBeenCalledTimes(2)
})
