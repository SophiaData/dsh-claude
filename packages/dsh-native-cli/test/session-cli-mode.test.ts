import { describe, expect, it, vi } from 'vitest'
import { createNativeCliVisibility, mainViewSessionId, NATIVE_MAIN_PANEL_ID } from '../src/session-cli-mode.js'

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

const sessionList = (mainId: string | null, ids = mainId ? [mainId] : []) => ({
  ids,
  byId: Object.fromEntries(ids.map(id => [id, {
    id, displayTitle: id, retainedBy: id === mainId ? { mainView: 1 } : {},
  }])),
})

const row = (sessionId: string) => ({ sessionId, terminalId: `terminal-${sessionId}`, status: 'running' })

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
