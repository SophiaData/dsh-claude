import { describe, expect, it, vi } from 'vitest'
import { createNativeCliVisibility, mainViewSessionId, NATIVE_MAIN_PANEL_ID } from '../src/session-cli-mode.js'
import { createNativePresetFailures } from '../src/preset-cli-driver.js'

function observable<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: T) {
      value = next
      for (const listener of [...listeners]) listener()
    },
  }
}

const officialPreset = (value: string) => value === 'standard' || value.startsWith('native-cli-') ? value : `native-cli-${value}`
const sessionList = (mainId: string | null, ids = mainId ? [mainId] : [], presets: Record<string, string> = {}) => ({
  ids,
  byId: Object.fromEntries(ids.map(id => [id, {
    id, displayTitle: id, blank: true, retainedBy: id === mainId ? { mainView: 1 } : {},
    projectionValues: { agentPreset: officialPreset(presets[id] ?? 'claude') },
  }])),
})

const row = (sessionId: string, preset = 'claude') => ({ sessionId, preset, terminalId: `terminal-${sessionId}`, status: 'running' })

function inventory(rows: Array<ReturnType<typeof row>> = [], { loaded = true } = {}) {
  const state = observable({ rows, loaded, loading: false, error: null as string | null, revision: 1 })
  return { ...state, refresh: vi.fn(async () => true) }
}

function layout(activePanelId: string | null = null) {
  const panelInfo = observable({ activePanelId })
  const selectPanel = vi.fn((panel: string | null) => panelInfo.set({ activePanelId: panel }))
  return { panelInfo, selectPanel }
}

describe('native CLI session visibility', () => {
  it('uses only the real mainView session and never guesses the first listed session', () => {
    expect(mainViewSessionId(sessionList('session-b', ['session-a', 'session-b']))).toBe('session-b')
    expect(mainViewSessionId(sessionList(null, ['session-a']))).toBeNull()
    expect(mainViewSessionId(undefined)).toBeNull()
  })

  it('shows the terminal only for the session that owns it and follows session switches', () => {
    const sessions = observable(sessionList('session-plain', ['session-plain', 'session-cli']))
    const terminals = inventory([row('session-cli')])
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.selectPanel).not.toHaveBeenCalled()

    sessions.set(sessionList('session-cli', ['session-plain', 'session-cli']))
    expect(view.selectPanel).toHaveBeenLastCalledWith(NATIVE_MAIN_PANEL_ID)
    sessions.set(sessionList('session-plain', ['session-plain', 'session-cli']))
    expect(view.selectPanel).toHaveBeenLastCalledWith(null)
    sessions.set(sessionList('session-cli', ['session-plain', 'session-cli']))
    expect(view.selectPanel.mock.calls).toEqual([[NATIVE_MAIN_PANEL_ID], [null], [NATIVE_MAIN_PANEL_ID]])
    visibility.dispose()
  })

  it('does not take over a different global panel or return there on its own', () => {
    const sessions = observable(sessionList('session-cli', ['session-cli']))
    const terminals = inventory([row('session-cli')])
    const view = layout('plugins')
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.selectPanel).not.toHaveBeenCalled()
    view.panelInfo.set({ activePanelId: null })
    expect(view.selectPanel).toHaveBeenCalledTimes(1)
    expect(view.selectPanel).toHaveBeenLastCalledWith(NATIVE_MAIN_PANEL_ID)
    visibility.dispose()
  })

  it('returns to Conversation once the Host inventory confirms the terminal is gone', () => {
    const sessions = observable(sessionList('session-cli', ['session-cli']))
    const terminals = inventory([row('session-cli')])
    const view = layout(NATIVE_MAIN_PANEL_ID)
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.selectPanel).not.toHaveBeenCalled()
    terminals.set({ ...terminals.getSnapshot(), rows: [], revision: 2 })
    expect(view.selectPanel).toHaveBeenCalledWith(null)
    visibility.dispose()
  })

  it('leaves the native panel when the official preset becomes non-native or names a different CLI', () => {
    const sessions = observable(sessionList('session-cli', ['session-cli']))
    const terminals = inventory([row('session-cli', 'claude')])
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    // Switching preset is authoritative even before the driver has finished
    // closing the previous terminal. A terminal for another CLI cannot hold
    // the Conversation host.
    sessions.set(sessionList('session-cli', ['session-cli'], { 'session-cli': 'codex' }))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    sessions.set(sessionList('session-cli', ['session-cli'], { 'session-cli': 'standard' }))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    sessions.set(sessionList('session-cli', ['session-cli'], { 'session-cli': 'codex' }))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    // Once the replacement terminal is actually confirmed for Codex, it can open.
    terminals.set({ ...terminals.getSnapshot(), revision: 2, rows: [row('session-cli', 'codex')] })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    visibility.dispose()
  })

  it('refreshes Host inventory on a real session switch and adopts that session’s terminal', async () => {
    const sessions = observable(sessionList('session-a', ['session-a', 'session-b']))
    const terminals = inventory([row('session-a')])
    let reads = 0
    terminals.refresh.mockImplementation(async () => {
      reads++
      terminals.set({
        ...terminals.getSnapshot(), revision: 10 + reads,
        rows: reads === 1 ? [row('session-a')] : [row('session-b')],
        loaded: true, loading: false, error: null,
      })
      return true
    })
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    await vi.waitFor(() => expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID))
    sessions.set(sessionList('session-b', ['session-a', 'session-b']))
    await vi.waitFor(() => expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID))
    expect(terminals.refresh.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(view.selectPanel.mock.calls.at(-1)).toEqual([NATIVE_MAIN_PANEL_ID])
    visibility.dispose()
  })

  it('returns to Conversation on a real switch during a pending read, then opens the confirmed new owner', async () => {
    const sessions = observable(sessionList('session-a', ['session-a', 'session-b']))
    const terminals = inventory([row('session-a')])
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    const reads = terminals.refresh.mock.calls.length
    terminals.set({ ...terminals.getSnapshot(), loading: true, revision: 2 })
    sessions.set(sessionList('session-b', ['session-a', 'session-b']))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(terminals.refresh.mock.calls.length).toBeGreaterThan(reads)
    // B arrives in a settled read: it is now known to own a terminal.
    terminals.set({ ...terminals.getSnapshot(), rows: [row('session-a'), row('session-b')], loading: false, loaded: true, revision: 3 })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    visibility.dispose()
  })

  it('keeps the plain session visible when the read after a switch fails, and keeps refreshing on switches', async () => {
    const sessions = observable(sessionList('session-a', ['session-a', 'session-b']))
    const terminals = inventory([row('session-a')])
    const view = layout()
    let reads = 0
    terminals.refresh.mockImplementation(async () => {
      reads++
      if (reads > 1) terminals.set({ ...terminals.getSnapshot(), loading: false, error: 'Host unavailable', revision: 2 + reads })
      return reads === 1
    })
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    sessions.set(sessionList('session-b', ['session-a', 'session-b']))
    await vi.waitFor(() => expect(terminals.getSnapshot().error).toBe('Host unavailable'))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    sessions.set(sessionList('session-a', ['session-a', 'session-b']))
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    sessions.set(sessionList('session-b', ['session-a', 'session-b']))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(reads).toBeGreaterThanOrEqual(4)
    visibility.dispose()
  })

  it('returns from a native panel when the Workspace no longer has a mainView session', () => {
    const sessions = observable(sessionList('session-a', ['session-a']))
    const terminals = inventory([row('session-a')])
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    const reads = terminals.refresh.mock.calls.length
    sessions.set(sessionList(null, ['session-a']))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(terminals.refresh.mock.calls.length).toBeGreaterThan(reads)
    // Even a later successful inventory cannot reopen without a real mainView.
    terminals.set({ ...terminals.getSnapshot(), revision: 3 })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    visibility.dispose()
  })

  it('waits for inventory before deciding that a mounted native panel has no owner', () => {
    const sessions = observable(sessionList('session-cli', ['session-cli']))
    const terminals = inventory([], { loaded: false })
    const view = layout(NATIVE_MAIN_PANEL_ID)
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(view.selectPanel).not.toHaveBeenCalled()
    visibility.dispose()
  })

  it('admits only the launched session until its Host row arrives, and does not hijack another selection', () => {
    const sessions = observable(sessionList('session-new', ['session-new']))
    const terminals = inventory()
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(visibility.admit('session-new')).toBe(true)
    expect(view.selectPanel.mock.calls).toEqual([[NATIVE_MAIN_PANEL_ID]])
    // The admitted session keeps its view while its terminal is not yet in the snapshot.
    terminals.set({ ...terminals.getSnapshot(), revision: 2, loading: true })
    expect(view.selectPanel).toHaveBeenCalledTimes(1)
    terminals.set({ ...terminals.getSnapshot(), rows: [row('session-new')], loading: false, revision: 3 })
    expect(view.selectPanel).toHaveBeenCalledTimes(1)
    // Switching to another session must not transfer the optimistic ownership.
    sessions.set(sessionList('session-other', ['session-new', 'session-other']))
    expect(view.selectPanel).toHaveBeenLastCalledWith(null)
    expect(visibility.admit('session-new')).toBe(false)
    visibility.dispose()
  })

  it('drops optimistic ownership when the succeeding Host read has no terminal for that session', () => {
    const sessions = observable(sessionList('session-new', ['session-new']))
    const terminals = inventory()
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(visibility.admit('session-new')).toBe(true)
    terminals.set({ ...terminals.getSnapshot(), rows: [], loaded: true, loading: false, revision: 2 })
    expect(view.selectPanel.mock.calls).toEqual([[NATIVE_MAIN_PANEL_ID], [null]])
    visibility.dispose()
  })

  it('does not carry optimistic ownership into another official preset', () => {
    const sessions = observable(sessionList('session-new', ['session-new']))
    const terminals = inventory()
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(visibility.admit('session-new')).toBe(true)
    sessions.set(sessionList('session-new', ['session-new'], { 'session-new': 'codex' }))
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    terminals.set({ ...terminals.getSnapshot(), revision: 2, rows: [row('session-new', 'claude')] })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    terminals.set({ ...terminals.getSnapshot(), revision: 3, rows: [row('session-new', 'codex')] })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    visibility.dispose()
  })

  it('does not admit a generic Claude or other same-named runtime as this terminal package', () => {
    const raw = sessionList('session-new', ['session-new'])
    raw.byId['session-new'].projectionValues.agentPreset = 'claude'
    const sessions = observable(raw)
    const terminals = inventory()
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    expect(visibility.admit('session-new')).toBe(false)
    expect(view.selectPanel).not.toHaveBeenCalled()
    // Even a stale terminal row with the same CLI name cannot assert ownership
    // when the official preset does not use this package's specific name.
    terminals.set({ ...terminals.getSnapshot(), revision: 2, rows: [row('session-new', 'claude')] })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    visibility.dispose()
  })

  it('keeps a failed native transition visible, including failed release when returning to Conversation, until cleared', () => {
    const sessions = observable(sessionList('session-new', ['session-new']))
    const terminals = inventory()
    const view = layout()
    const failures = createNativePresetFailures()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view, failures })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    // A failed launch on the still-selected native preview remains visible so
    // the failure and retry affordance cannot be hidden behind Conversation.
    failures.report({ sessionId: 'session-new', preset: 'claude', message: '启动失败', detail: 'missing' })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    failures.clear('session-new')
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    // Another preview or another Session cannot make this one appear failed.
    failures.report({ sessionId: 'session-new', preset: 'codex', message: '别的预览失败', detail: 'x' })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    failures.report({ sessionId: 'session-other', preset: 'claude', message: '别的会话失败', detail: 'x' })
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(failures.getSnapshot('session-new')).toMatchObject({ preset: 'codex', detail: 'x' })
    failures.clear('session-other')
    expect(failures.getSnapshot('session-new')).toMatchObject({ preset: 'codex', detail: 'x' })
    failures.clear('session-new')
    // A failed release while changing to a plain preset is also not hidden:
    // the unconfirmed runtime still belongs to this preview until handled.
    sessions.set(sessionList('session-new', ['session-new'], { 'session-new': 'standard' }))
    failures.report({ sessionId: 'session-new', preset: null, message: '旧终端回收未确认', detail: 'busy' })
    expect(view.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    failures.clear('session-new')
    expect(view.panelInfo.getSnapshot().activePanelId).toBeNull()
    visibility.dispose()
  })

  it('stops following sessions after disposal', () => {
    const sessions = observable(sessionList('session-plain', ['session-plain', 'session-cli']))
    const terminals = inventory([row('session-cli')])
    const view = layout()
    const visibility = createNativeCliVisibility({ sessions: { list: sessions }, inventory: terminals, layout: view })
    visibility.dispose()
    sessions.set(sessionList('session-cli', ['session-plain', 'session-cli']))
    expect(view.selectPanel).not.toHaveBeenCalled()
  })
})
