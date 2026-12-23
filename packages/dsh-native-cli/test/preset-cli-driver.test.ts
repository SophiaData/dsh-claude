import { describe, expect, it, vi } from 'vitest'
import { createNativePresetDriver, nativePresetOfSession } from '../src/preset-cli-driver.js'

function store<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
  }
}

function session(overrides: Record<string, unknown> = {}) {
  return {
    ids: ['s-a', 's-b'],
    byId: {
      's-a': { blank: true, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'claude' } },
      's-b': { blank: true, retainedBy: {}, projectionValues: { agentPreset: 'codex' } },
    },
    ...overrides,
  }
}

function setup({ phase = 'idle', running = false, rows = [] as Array<Record<string, unknown>> } = {}) {
  const sessions = store(session())
  const inventory = store({ rows, loaded: true, loading: false, error: null, revision: 1 })
  const view = {
    state: { phase, error: null as string | null } as { phase: string; error: string | null },
    getSnapshot: () => view.state,
    refresh: vi.fn(async () => {}),
    launch: vi.fn(async (preset: string) => { view.state.phase = 'running'; view.launchedPreset = preset }),
    launchedPreset: '',
    dispose: vi.fn(),
  }
  const createNative = vi.fn((_id: string) => view)
  const revealNative = vi.fn((_id: string) => true)
  const onError = vi.fn()
  const driver = createNativePresetDriver({ sessions: { list: sessions } as any, inventory: inventory as any, createNative, revealNative, onError })
  return { sessions, inventory, view, createNative, revealNative, onError, driver }
}

describe('native CLI follows the official Session preset', () => {
  it('reads the current official projection and falls back to the documented legacy summary field', () => {
    const current = { byId: { s: { projectionValues: { agentPreset: 'codex' }, agentPreset: 'claude' } } }
    expect(nativePresetOfSession(current as any, 's')).toBe('codex')
    expect(nativePresetOfSession({ byId: { s: { agentPreset: 'agy' } } } as any, 's')).toBe('agy')
    expect(nativePresetOfSession({ byId: { s: { projectionValues: { agentPreset: 'standard' } } } } as any, 's')).toBeNull()
  })

  it('launches the selected real CLI once for the exact blank active Session, then reveals it', async () => {
    const f = setup()
    await vi.waitFor(() => expect(f.createNative).toHaveBeenCalledWith('s-a'))
    await vi.waitFor(() => expect(f.revealNative).toHaveBeenCalledWith('s-a'))
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.view.launch).toHaveBeenCalledWith('claude')
    expect(f.createNative).toHaveBeenCalledTimes(1)
    expect(f.onError).not.toHaveBeenCalled()
    f.inventory.set({ ...f.inventory.getSnapshot(), revision: 2, rows: [{ sessionId: 's-a', preset: 'claude', status: 'running' }] })
    f.driver.reconcile()
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('does not launch for another session, a non-native preset or a non-blank existing conversation', async () => {
    const f = setup()
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenCalledTimes(1))
    f.sessions.set(session({
      byId: {
        's-a': { blank: true, retainedBy: {}, projectionValues: { agentPreset: 'claude' } },
        's-b': { blank: true, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'standard' } },
      },
    }))
    f.sessions.set(session({
      byId: {
        's-a': { blank: false, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'claude' } },
      },
      ids: ['s-a'],
    }))
    expect(f.createNative).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('never duplicates an already running/starting Session process', async () => {
    for (const status of ['running', 'starting']) {
      const f = setup({ rows: [{ sessionId: 's-a', preset: 'claude', status }] })
      await Promise.resolve()
      await Promise.resolve()
      expect(f.createNative).not.toHaveBeenCalled()
      expect(f.view.launch).not.toHaveBeenCalled()
      f.driver.dispose()
    }
  })

  it('ignores an exited terminal forever for the same still-selected preset and does not relaunch on inventory updates', async () => {
    const f = setup()
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenCalledTimes(1))
    f.inventory.set({ ...f.inventory.getSnapshot(), revision: 2, rows: [{ sessionId: 's-a', preset: 'claude', status: 'exited' }] })
    f.view.state.phase = 'exited'
    f.driver.reconcile()
    await Promise.resolve()
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('a real preset change launches its CLI; returning to the first preset is a new explicit choice', async () => {
    const f = setup()
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenCalledTimes(1))
    f.inventory.set({ ...f.inventory.getSnapshot(), revision: 2, rows: [{ sessionId: 's-a', preset: 'claude', status: 'exited' }] })
    f.view.state.phase = 'exited'
    f.sessions.set(session({
      byId: { 's-a': { blank: true, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'codex' } } },
      ids: ['s-a'],
    }))
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenLastCalledWith('codex'))
    // The already-launched fake does not create another running row until the
    // old exited row is replaced by a new Host launch.
    f.inventory.set({ ...f.inventory.getSnapshot(), revision: 3, rows: [{ sessionId: 's-a', preset: 'codex', status: 'exited' }] })
    f.view.state.phase = 'exited'
    f.sessions.set(session({
      byId: { 's-a': { blank: true, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'claude' } } },
      ids: ['s-a'],
    }))
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenLastCalledWith('claude'))
    expect(f.view.launch).toHaveBeenCalledTimes(3)
    f.driver.dispose()
  })

  it('reports a launch failure once without retrying until the preset actually changes', async () => {
    const f = setup()
    f.view.launch.mockRejectedValueOnce(new Error('CLI unavailable'))
    await vi.waitFor(() => expect(f.onError).toHaveBeenCalledTimes(1))
    f.inventory.set({ ...f.inventory.getSnapshot(), revision: 2, rows: [] })
    f.driver.reconcile()
    await Promise.resolve()
    expect(f.onError).toHaveBeenCalledTimes(1)
    expect(f.createNative).toHaveBeenCalledTimes(1)
    f.driver.dispose()
  })

  it('a late launch response from a superseded choice reveals nothing and does not overwrite the new attempt', async () => {
    const f = setup()
    let finish!: () => void
    f.view.launch.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    await vi.waitFor(() => expect(f.view.launch).toHaveBeenCalledTimes(1))
    f.driver.dispose()
    finish()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    expect(f.createNative).toHaveBeenCalledTimes(1)
    expect(f.revealNative).not.toHaveBeenCalled()
    expect(f.onError).not.toHaveBeenCalled()
  })

  it('validates the public stores and callbacks instead of guessing them', () => {
    expect(() => createNativePresetDriver({ sessions: {}, inventory: {}, createNative: vi.fn(), revealNative: vi.fn() } as any)).toThrow(TypeError)
  })
})
