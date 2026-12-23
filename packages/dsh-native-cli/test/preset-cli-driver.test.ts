import { describe, expect, it, vi } from 'vitest'
import { nativePanelState } from '../src/panel-core.js'
import { createNativePresetDriver, nativePresetOfSession } from '../src/preset-cli-driver.js'

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
  }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function sessionList(assignments: Record<string, string | null> = { 's-a': 'claude' }, mainId: string | null = 's-a') {
  const ids = Object.keys(assignments)
  // Fixtures use the CLI name as shorthand; the official projection carries
  // this package's specific trigger name, registered by the Host preview entry.
  const official = (value: string | null) => value === null || value === 'standard' || value.startsWith('native-cli-')
    ? value : `native-cli-${value}`
  return {
    ids,
    byId: Object.fromEntries(ids.map(id => [id, {
      blank: true, retainedBy: id === mainId ? { mainView: 1 } : {},
      projectionValues: { agentPreset: official(assignments[id]) },
    }])),
  }
}

/**
 * Owned PTY substitute that keeps the Host service's one-owner rule:
 * `launch` rejects until the old terminal id was closed and confirmed gone.
 */
function createFixture(assignments: Record<string, string | null> = { 's-a': 'claude' }, mainId = 's-a') {
  const sessionStore = store(sessionList(assignments, mainId))
  const invStore = store({ rows: [] as any[], loaded: true, loading: false, error: null as string | null, revision: 0 })
  const rows = new Map<string, any>()
  const owners = new Map<string, string>()
  const launches: Array<{ sessionId: string; preset: string }> = []
  const closes: Array<{ sessionId: string; id: string }> = []
  let serial = 0
  let holdPreset: string | null = null
  let releaseHeld: (() => void) | null = null
  let closeFailure = false
  const createRow = (request: { sessionId: string; preset: string; cols: number; rows: number }) => {
    launches.push({ sessionId: request.sessionId, preset: request.preset })
    if (owners.has(request.sessionId)) throw new Error('此会话已关联一个原生终端，请先关闭原终端')
    const row = { id: `terminal-${++serial}`, terminalId: `terminal-${serial}`, sessionId: request.sessionId,
      preset: request.preset, status: 'running', exitCode: null, cols: request.cols, rows: request.rows }
    rows.set(row.id, row)
    owners.set(request.sessionId, row.id)
    return { sessionId: request.sessionId, terminal: { ...row } }
  }
  const transport = {
    list: vi.fn(async () => [...rows.values()].map(row => ({ ...row }))),
    launch: vi.fn(async (request: any) => {
      if (holdPreset === request.preset) {
        holdPreset = null
        return new Promise((resolve, reject) => {
          releaseHeld = () => {
            try { resolve(createRow(request)) } catch (error) { reject(error) }
          }
        })
      }
      return createRow(request)
    }),
    input: vi.fn(async () => {}),
    resize: vi.fn(async () => {}),
    close: vi.fn(async ({ sessionId, id }: { sessionId: string; id: string }) => {
      closes.push({ sessionId, id })
      if (closeFailure) throw new Error('close confirmation failed')
      const row = rows.get(id)
      if (!row || row.sessionId !== sessionId) throw new Error('当前原生终端不存在')
      rows.delete(id)
      owners.delete(sessionId)
      return { exitCode: 0 }
    }),
    stream: vi.fn(({ id }: any, onItem: any) => {
      queueMicrotask(() => { if (rows.has(id)) onItem({ type: 'ready', id, snapshotBytes: 0 }) })
      return () => {}
    }),
  }
  const inventory = {
    ...invStore,
    refresh: vi.fn(async () => {
      const snapshot = invStore.getSnapshot()
      invStore.set({ ...snapshot, rows: await transport.list(), loaded: true, loading: false, error: null, revision: snapshot.revision + 1 })
      return true
    }),
  }
  const createNative = vi.fn((id: string) => nativePanelState({ transport: transport as any, sessionId: id }))
  const revealNative = vi.fn((_id: string) => true)
  const onError = vi.fn()
  const driver = createNativePresetDriver({
    sessions: { list: sessionStore } as any, inventory: inventory as any, createNative, revealNative, onError,
  })
  const choose = (assignments: Record<string, string | null>, id: string | null = 's-a') => sessionStore.set(sessionList(assignments, id))
  const finishHeld = () => { if (!releaseHeld) throw new Error('launch was not held'); const finish = releaseHeld; releaseHeld = null; finish() }
  return { sessionStore, inventory, transport, rows, owners, launches, closes, createNative, revealNative, onError, driver, choose,
    holdPreset: (preset: string) => { holdPreset = preset }, finishHeld,
    failClose: (fail = true) => { closeFailure = fail },
    exit: async (sessionId: string) => {
      const id = owners.get(sessionId); const row = id && rows.get(id)
      if (!row) throw new Error('missing terminal to exit')
      row.status = 'exited'; row.exitCode = 0
      await inventory.refresh(); await tick()
    },
  }
}

describe('native CLI follows the official Session preset', () => {
  it('reads the official projection before the documented legacy summary field', () => {
    const current = { byId: { s: { projectionValues: { agentPreset: 'native-cli-codex' }, agentPreset: 'native-cli-claude' } } }
    expect(nativePresetOfSession(current as any, 's')).toBe('codex')
    expect(nativePresetOfSession({ byId: { s: { agentPreset: 'native-cli-agy' } } } as any, 's')).toBe('agy')
    expect(nativePresetOfSession({ byId: { s: { projectionValues: { agentPreset: 'standard' } } } } as any, 's')).toBeNull()
    // Generic runtime names belong to other compositions and must never be
    // claimed as this terminal package's marker.
    for (const generic of ['claude', 'codex', 'agy', 'native-cli-claude-other', ' ']) {
      expect(nativePresetOfSession({ byId: { s: { projectionValues: { agentPreset: generic } } } } as any, 's')).toBeNull()
    }
  })

  it('launches a genuine terminal for the exact blank active Session, then presents the running preset once', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.revealNative).toHaveBeenCalledTimes(1))
    f.driver.reconcile()
    await tick()
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }])
    expect(f.rows.get('terminal-1')).toMatchObject({ sessionId: 's-a', preset: 'claude', status: 'running' })
    expect(f.revealNative).toHaveBeenCalledWith('s-a')
    expect(f.onError).not.toHaveBeenCalled()
    f.driver.dispose()
  })

  it('never launches from another composition that merely uses a generic claude, codex or agy name', async () => {
    const f = createFixture({ 's-a': 'standard' })
    const original = f.sessionStore.getSnapshot()
    for (const generic of ['claude', 'codex', 'agy']) {
      f.sessionStore.set({ ...original, byId: { 's-a': { ...original.byId['s-a'], projectionValues: { agentPreset: generic } } } })
      f.driver.reconcile(); await tick()
      expect(f.launches).toEqual([])
      expect(f.revealNative).not.toHaveBeenCalled()
    }
    // Selecting a preset with this package's specific name is the only path
    // that starts its terminal.
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.launches).toHaveLength(1))
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }])
    expect(f.onError).not.toHaveBeenCalled()
    f.driver.dispose()
  })

  it('never launches for an inactive Session, a non-native preset or a non-blank DSH conversation', async () => {
    const f = createFixture({ 's-a': 'standard', 's-b': 'codex' }, 's-a')
    await tick(); await tick()
    expect(f.launches).toEqual([])
    f.choose({ 's-a': 'standard', 's-b': 'codex' }, 's-b')
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    expect(f.launches).toEqual([{ sessionId: 's-b', preset: 'codex' }])
    const before = f.launches.length
    const state = f.sessionStore.getSnapshot()
    state.byId['s-b'].blank = false
    f.sessionStore.set({ ...state })
    f.driver.reconcile(); await tick()
    expect(f.launches).toHaveLength(before)
    f.driver.dispose()
  })

  it('does not relaunch a terminal that exited under the same still-selected preset', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    await f.exit('s-a')
    f.choose({ 's-a': 'claude' })
    await tick(); await tick()
    expect(f.transport.close).not.toHaveBeenCalled()
    expect(f.launches).toHaveLength(1)
    expect(f.revealNative).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('closes and confirms the old preset before launching a newly selected CLI', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    const oldId = f.owners.get('s-a')!
    f.choose({ 's-a': 'codex' })
    await vi.waitFor(() => expect([...f.rows.values()].some(row => row.preset === 'codex' && row.status === 'running')).toBe(true))
    expect(f.transport.close).toHaveBeenCalledWith({ sessionId: 's-a', id: oldId })
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }, { sessionId: 's-a', preset: 'codex' }])
    expect(f.revealNative.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(f.onError).not.toHaveBeenCalled()
    // The same Codex terminal is not reopened by another inventory round.
    await f.inventory.refresh(); await tick()
    expect(f.launches).toHaveLength(2)
    f.driver.dispose()
  })

  it('leaves a non-native preset, releases its old terminal, and can launch again after a new explicit native choice', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    f.choose({ 's-a': 'standard' })
    await vi.waitFor(() => expect(f.rows.size).toBe(0))
    expect(f.transport.close).toHaveBeenCalledTimes(1)
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }, { sessionId: 's-a', preset: 'claude' }])
    f.driver.dispose()
  })

  it('serializes a preset change during a held launch: closes the unwanted real Claude terminal, then launches Codex', async () => {
    const h = createFixture({ 's-a': 'standard' })
    await tick()
    h.holdPreset('claude')
    h.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(h.transport.launch).toHaveBeenCalledTimes(1))
    expect(h.rows.size).toBe(0)
    h.choose({ 's-a': 'codex' })
    await tick()
    // The first launch is still in flight, so no second launch may be sent.
    expect(h.transport.launch).toHaveBeenCalledTimes(1)
    h.finishHeld()
    await vi.waitFor(() => expect([...h.rows.values()].some(row => row.preset === 'codex' && row.status === 'running')).toBe(true))
    expect(h.transport.launch.mock.calls.map(call => call[0].preset)).toEqual(['claude', 'codex'])
    expect(h.transport.close).toHaveBeenCalledTimes(1)
    expect(h.transport.close.mock.calls[0][0]).toMatchObject({ sessionId: 's-a', id: 'terminal-1' })
    expect(h.revealNative).toHaveBeenCalledTimes(1)
    expect(h.revealNative).toHaveBeenCalledWith('s-a')
    expect(h.onError).not.toHaveBeenCalled()
    h.driver.dispose()
  })

  it('switching Session during a held launch closes the now-unwanted new PTY without reporting a user cancellation as a failure', async () => {
    const f = createFixture({ 's-a': 'standard', 's-b': 'standard' }, 's-a')
    await tick()
    f.holdPreset('claude')
    f.choose({ 's-a': 'claude', 's-b': 'standard' })
    await vi.waitFor(() => expect(f.transport.launch).toHaveBeenCalledTimes(1))
    f.choose({ 's-a': 'claude', 's-b': 'standard' }, 's-b')
    await tick()
    f.finishHeld()
    await vi.waitFor(() => expect(f.rows.size).toBe(0))
    expect(f.transport.close).toHaveBeenCalledTimes(1)
    expect(f.revealNative).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
    f.driver.dispose()
  })

  it('reports a failed launch once and does not retry from the refreshes until the preset actually changes', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    f.transport.launch.mockRejectedValueOnce(new Error('CLI unavailable'))
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.onError).toHaveBeenCalledTimes(1))
    expect(f.onError.mock.calls[0]).toEqual(['原生 CLI 未能由此会话的预设启动', 'CLI unavailable'])
    expect(f.driver.failures.getSnapshot('s-a')).toEqual({
      sessionId: 's-a', preset: 'claude', message: '原生 CLI 未能由此会话的预设启动', detail: 'CLI unavailable',
    })
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.transport.launch).toHaveBeenCalledTimes(1)
    expect(f.launches).toHaveLength(0)
    f.choose({ 's-a': 'standard' }); await tick()
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    expect(f.transport.launch).toHaveBeenCalledTimes(2)
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }])
    f.driver.dispose()
  })

  it('surfaces a launch failure and retries only on the explicit request', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    f.transport.launch.mockRejectedValueOnce(new Error('CLI unavailable'))
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).not.toBeNull())
    f.driver.reconcile(); await f.inventory.refresh(); await tick()
    expect(f.transport.launch).toHaveBeenCalledTimes(1)
    f.driver.retry()
    await vi.waitFor(() => expect(f.launches).toHaveLength(1))
    expect(f.transport.launch).toHaveBeenCalledTimes(2)
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    expect(f.revealNative).toHaveBeenCalledWith('s-a')
    f.driver.dispose()
  })

  it('does not launch a replacement if closing the old terminal is not confirmed', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    f.failClose()
    f.choose({ 's-a': 'codex' })
    await vi.waitFor(() => expect(f.onError).toHaveBeenCalledTimes(1))
    expect(f.driver.failures.getSnapshot('s-a')).toMatchObject({ sessionId: 's-a', preset: 'codex', message: '原生 CLI 未能确认旧终端回收' })
    expect(f.transport.launch.mock.calls.map(call => call[0].preset)).toEqual(['claude'])
    expect([...f.rows.values()][0].preset).toBe('claude')
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.transport.launch.mock.calls.map(call => call[0].preset)).toEqual(['claude'])
    f.failClose(false)
    f.driver.retry()
    await vi.waitFor(() => expect([...f.rows.values()][0]?.preset === 'codex').toBe(true))
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }, { sessionId: 's-a', preset: 'codex' }])
    f.driver.dispose()
  })

  it('keeps the update failure fenced when the Host still records the same-preset terminal', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    const launch = f.transport.launch.getMockImplementation()!
    f.transport.launch.mockImplementationOnce(async (request: any) => {
      await launch(request)
      throw new Error('launch acknowledgement lost')
    })
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).not.toBeNull())
    expect(f.rows.size).toBe(1)
    expect(f.revealNative).not.toHaveBeenCalled()
    // Session/inventory refreshes must not turn this failed attempt into a
    // healthy presentation merely because a Host row exists.
    f.choose({ 's-a': 'claude' })
    await f.inventory.refresh()
    f.driver.reconcile(); await tick(); await tick()
    expect(f.driver.failures.getSnapshot('s-a')).toMatchObject({ preset: 'claude', detail: 'launch acknowledgement lost' })
    expect(f.transport.launch).toHaveBeenCalledTimes(1)
    expect(f.revealNative).not.toHaveBeenCalled()
    // Explicit retry can adopt that proven owner without launching a duplicate.
    f.driver.retry()
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).toBeNull())
    await vi.waitFor(() => expect(f.revealNative).toHaveBeenCalledWith('s-a'))
    expect(f.rows.size).toBe(1)
    expect(f.transport.launch).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('keeps failures separate when both Sessions fail and retries only the current one', async () => {
    const f = createFixture({ 's-a': 'standard', 's-b': 'standard' })
    await tick()
    let launchesBefore = f.transport.launch.mock.calls.length
    f.transport.launch.mockRejectedValueOnce(new Error('Claude unavailable'))
    f.choose({ 's-a': 'claude', 's-b': 'standard' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')?.detail).toBe('Claude unavailable'))
    f.choose({ 's-a': 'claude', 's-b': 'standard' }, 's-b')
    await tick()
    f.transport.launch.mockRejectedValueOnce(new Error('Codex unavailable'))
    f.choose({ 's-a': 'claude', 's-b': 'codex' }, 's-b')
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-b')?.detail).toBe('Codex unavailable'))
    expect(f.driver.failures.getSnapshot('s-a')).toMatchObject({ sessionId: 's-a', preset: 'claude', detail: 'Claude unavailable' })
    expect(f.driver.failures.getSnapshot('s-b')).toMatchObject({ sessionId: 's-b', preset: 'codex', detail: 'Codex unavailable' })
    f.choose({ 's-a': 'claude', 's-b': 'codex' }, 's-a')
    await tick(); await f.inventory.refresh(); await tick()
    expect(f.transport.launch).toHaveBeenCalledTimes(launchesBefore + 2)
    expect(f.driver.failures.getSnapshot('s-a')?.detail).toBe('Claude unavailable')
    f.driver.retry()
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).toBeNull())
    expect(f.driver.failures.getSnapshot('s-b')?.detail).toBe('Codex unavailable')
    expect(f.transport.launch.mock.calls.slice(launchesBefore).map(call => call[0].sessionId)).toEqual(['s-a', 's-b', 's-a'])
    f.driver.dispose()
  })

  it('fences and reports a createNative failure before any attempt record exists', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    f.createNative.mockImplementationOnce(() => { throw new Error('create seam failed') })
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')?.detail).toBe('create seam failed'))
    const calls = f.createNative.mock.calls.length
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.createNative).toHaveBeenCalledTimes(calls)
    expect(f.transport.launch).not.toHaveBeenCalled()
    f.driver.retry()
    await vi.waitFor(() => expect(f.launches).toHaveLength(1))
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    f.driver.dispose()
  })

  it('fences and reports a view.refresh failure and retries only on request', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    const base = f.createNative.getMockImplementation()!
    f.createNative.mockImplementationOnce((id: string) => {
      const view = base(id)
      return { ...view, refresh: vi.fn(async () => { throw new Error('refresh seam failed') }) }
    })
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')?.detail).toBe('refresh seam failed'))
    const calls = f.createNative.mock.calls.length
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.createNative).toHaveBeenCalledTimes(calls)
    expect(f.transport.launch).not.toHaveBeenCalled()
    f.driver.retry()
    await vi.waitFor(() => expect(f.launches).toHaveLength(1))
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    f.driver.dispose()
  })

  it('fences a close seam exception during replacement and retries the full confirmed sequence', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    const base = f.createNative.getMockImplementation()!
    f.createNative.mockImplementationOnce((id: string) => {
      const view = base(id)
      return { ...view, close: vi.fn(async () => { throw new Error('close seam failed') }) }
    })
    f.choose({ 's-a': 'codex' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).toMatchObject({ preset: 'codex', detail: 'close seam failed' }))
    expect([...f.rows.values()][0].preset).toBe('claude')
    expect(f.transport.close).not.toHaveBeenCalled()
    const calls = f.createNative.mock.calls.length
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.createNative).toHaveBeenCalledTimes(calls)
    expect(f.transport.launch.mock.calls.map(call => call[0].preset)).toEqual(['claude'])
    f.driver.retry()
    await vi.waitFor(() => expect([...f.rows.values()][0]?.preset === 'codex').toBe(true))
    expect(f.transport.close).toHaveBeenCalledTimes(1)
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }, { sessionId: 's-a', preset: 'codex' }])
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    f.driver.dispose()
  })

  it('keeps a failed plain-preset release visible until an explicit successful retry', async () => {
    const f = createFixture()
    await vi.waitFor(() => expect(f.rows.size).toBe(1))
    const base = f.createNative.getMockImplementation()!
    f.createNative.mockImplementationOnce((id: string) => {
      const view = base(id)
      return { ...view, close: vi.fn(async () => { throw new Error('release seam failed') }) }
    })
    f.choose({ 's-a': 'standard' })
    await vi.waitFor(() => expect(f.driver.failures.getSnapshot('s-a')).toMatchObject({ preset: null, detail: 'release seam failed' }))
    expect([...f.rows.values()][0].preset).toBe('claude')
    const calls = f.createNative.mock.calls.length
    await f.inventory.refresh(); f.driver.reconcile(); await tick()
    expect(f.createNative).toHaveBeenCalledTimes(calls)
    expect(f.transport.close).not.toHaveBeenCalled()
    f.driver.retry()
    await vi.waitFor(() => expect(f.rows.size).toBe(0))
    expect(f.driver.failures.getSnapshot('s-a')).toBeNull()
    expect(f.launches).toEqual([{ sessionId: 's-a', preset: 'claude' }])
    expect(f.revealNative).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('disposing with a held launch lets the real state controller clean up the late Host-created PTY', async () => {
    const f = createFixture({ 's-a': 'standard' })
    await tick()
    f.holdPreset('claude')
    f.choose({ 's-a': 'claude' })
    await vi.waitFor(() => expect(f.transport.launch).toHaveBeenCalledTimes(1))
    f.driver.dispose()
    f.finishHeld()
    await vi.waitFor(() => expect(f.transport.close).toHaveBeenCalledTimes(1))
    expect(f.rows.size).toBe(0)
    expect(f.revealNative).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
  })

  it('validates the public stores and callbacks instead of guessing them', () => {
    expect(() => createNativePresetDriver({ sessions: {}, inventory: {}, createNative: vi.fn(), revealNative: vi.fn() } as any)).toThrow(TypeError)
  })
})
