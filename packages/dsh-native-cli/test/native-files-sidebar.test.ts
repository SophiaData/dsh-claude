// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createConversationSurfaceLayout, createNativeConversationSurface } from '../src/native-conversation-surface.js'
import { createNativeFilesSidebar } from '../src/native-files-sidebar.js'
import { NATIVE_MAIN_PANEL_ID } from '../src/session-cli-mode.js'
import { apply as applyPanel } from '../src/panel-mount.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

function observable<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
  }
}

function sessionsWith(mainId: string | null, presets: Record<string, string>) {
  const ids = Object.keys(presets)
  return {
    ids,
    byId: Object.fromEntries(ids.map(id => [id, {
      id, displayTitle: id, title: id, blank: false,
      retainedBy: id === mainId ? { mainView: 1 } : {},
      projectionValues: { agentPreset: presets[id] },
    }])) as Record<string, any>,
  }
}

function sidebarHarness({ active = true, mounted = 'session-a', panelId = null }: {
  active?: boolean; mounted?: string | null; panelId?: string | null;
} = {}) {
  const sessions = observable(sessionsWith('session-a', { 'session-a': 'native-cli-claude' }))
  const mountedState = observable<string | undefined>(mounted ?? undefined)
  const layout = { panelInfo: observable({ activePanelId: panelId }) }
  const openTab = vi.fn()
  const sidebarRight = { mounted: mountedState, openTab }
  const onError = vi.fn()
  let activeNow = active
  const helper = createNativeFilesSidebar({
    sidebarRight, sessions: { list: sessions }, layout, isActive: () => activeNow, onError,
  })
  return { sessions, mounted: mountedState, layout, sidebarRight, openTab, onError, helper,
    setActive(value: boolean) { activeNow = value } }
}

describe('native Conversation surface', () => {
  it('shadows only main/conversation with the lower priority and restores it by disposing its entry', () => {
    const registrations: Array<{ options: any; render: any; dispose: ReturnType<typeof vi.fn> }> = []
    const slots = { register: vi.fn((options: any, render: any) => {
      const dispose = vi.fn()
      registrations.push({ options, render, dispose })
      return dispose
    }) }
    const render = vi.fn()
    const onShow = vi.fn()
    const surface = createNativeConversationSurface({ slots, render, onShow })
    expect(surface.isShown()).toBe(false)
    surface.show()
    surface.show()
    expect(registrations).toHaveLength(1)
    expect(registrations[0].options).toEqual({ name: 'main', key: 'conversation', priority: -1 })
    expect(registrations[0].render).toBe(render)
    expect(onShow).toHaveBeenCalledTimes(1)
    expect(surface.isShown()).toBe(true)
    surface.hide()
    surface.hide()
    expect(registrations[0].dispose).toHaveBeenCalledTimes(1)
    expect(surface.isShown()).toBe(false)
    surface.show()
    expect(registrations).toHaveLength(2)
    surface.dispose()
    expect(registrations[1].dispose).toHaveBeenCalledTimes(1)
    expect(surface.isShown()).toBe(false)
  })

  it('maps the existing visibility state machine without selecting a real global panel', () => {
    let shown = false
    const surface = { isShown: () => shown, show: vi.fn(() => { shown = true }), hide: vi.fn(() => { shown = false }) }
    const adapted = createConversationSurfaceLayout(surface)
    expect(adapted.panelInfo.getSnapshot().activePanelId).toBeNull()
    adapted.panelInfo.subscribe(() => {})()
    adapted.selectPanel(NATIVE_MAIN_PANEL_ID)
    expect(surface.show).toHaveBeenCalledTimes(1)
    expect(adapted.panelInfo.getSnapshot().activePanelId).toBe(NATIVE_MAIN_PANEL_ID)
    adapted.selectPanel(null)
    expect(surface.hide).toHaveBeenCalledTimes(1)
    expect(adapted.panelInfo.getSnapshot().activePanelId).toBeNull()
    expect(() => adapted.selectPanel('plugins')).toThrow(/不接管其他主面板/)
  })
})

describe('official DSH files sidebar', () => {
  it('waits for the native session to be mounted and then opens the official files page once', () => {
    const h = sidebarHarness({ mounted: null })
    expect(h.openTab).not.toHaveBeenCalled()
    h.mounted.set('session-a')
    expect(h.openTab).toHaveBeenCalledTimes(1)
    expect(h.openTab).toHaveBeenCalledWith('files')
    h.helper.attempt()
    h.layout.panelInfo.set({ activePanelId: null })
    h.sessions.set(sessionsWith('session-a', { 'session-a': 'native-cli-claude' }))
    expect(h.openTab).toHaveBeenCalledTimes(1)
    h.helper.dispose()
  })

  it('waits while the surface is inactive or another global panel is shown, and ignores ordinary sessions', () => {
    const h = sidebarHarness({ active: false })
    h.helper.attempt()
    expect(h.openTab).not.toHaveBeenCalled()
    h.setActive(true)
    h.helper.attempt()
    expect(h.openTab).toHaveBeenCalledTimes(1)

    const panel = sidebarHarness({ panelId: 'plugins' })
    expect(panel.openTab).not.toHaveBeenCalled()
    panel.layout.panelInfo.set({ activePanelId: null })
    expect(panel.openTab).toHaveBeenCalledTimes(1)
    panel.helper.dispose()

    const plainSessions = observable(sessionsWith('session-a', { 'session-a': 'standard' }))
    const mounted = observable<string | undefined>('session-a')
    const layout = { panelInfo: observable({ activePanelId: null }) }
    const openTab = vi.fn()
    const helper = createNativeFilesSidebar({ sidebarRight: { mounted, openTab }, sessions: { list: plainSessions },
      layout, isActive: () => true, onError: vi.fn() })
    expect(openTab).not.toHaveBeenCalled()
    plainSessions.set(sessionsWith('session-a', { 'session-a': 'native-cli-codex' }))
    expect(openTab).toHaveBeenCalledTimes(1)
    expect(openTab).toHaveBeenCalledWith('files')
    helper.dispose()
  })

  it('opens a separate files page when switching between native Sessions but never reopens a collapsed one', () => {
    const h = sidebarHarness()
    expect(h.openTab).toHaveBeenCalledTimes(1)
    h.mounted.set('session-b')
    h.sessions.set(sessionsWith('session-b', { 'session-a': 'native-cli-claude', 'session-b': 'native-cli-codex' }))
    expect(h.openTab.mock.calls).toEqual([['files'], ['files']])
    h.layout.panelInfo.set({ activePanelId: 'plugins' })
    h.layout.panelInfo.set({ activePanelId: null })
    h.helper.attempt()
    expect(h.openTab).toHaveBeenCalledTimes(2)
    h.helper.dispose()
  })

  it('contains an unavailable official files page to one report and never breaks the terminal', () => {
    const failing = sidebarHarness({ mounted: null })
    failing.openTab.mockImplementation(() => { throw new Error('files unavailable') })
    expect(() => failing.mounted.set('session-a')).not.toThrow()
    expect(failing.onError).toHaveBeenCalledTimes(1)
    failing.mounted.set('session-a')
    expect(failing.onError).toHaveBeenCalledTimes(1)
    failing.helper.dispose()
  })

  it('stops observing all official stores after disposal', () => {
    const h = sidebarHarness({ mounted: null })
    h.helper.dispose()
    h.mounted.set('session-a')
    h.layout.panelInfo.set({ activePanelId: 'plugins' })
    h.layout.panelInfo.set({ activePanelId: null })
    h.sessions.set(sessionsWith('session-a', { 'session-a': 'native-cli-codex' }))
    expect(h.openTab).not.toHaveBeenCalled()
  })
})

describe('native terminal official sidebar wiring', () => {
  it('keeps DSH Conversation selected, opens files through the official API, and restores the shipped panel on leaving', async () => {
    const registrations: Array<{ options: any; component: any; dispose: ReturnType<typeof vi.fn> }> = []
    const disposers = new Map<string, () => unknown>()
    const sessions = observable(sessionsWith('session-a', { 'session-a': 'native-cli-claude' }))
    const actualPanel = observable<{ activePanelId: string | null }>({ activePanelId: null })
    const layout = { panelInfo: actualPanel, selectPanel: vi.fn((id: string | null) => actualPanel.set({ activePanelId: id })) }
    const mounted = observable<string | undefined>('session-a')
    const sidebarRight = { mounted, openTab: vi.fn() }
    const row = { id: 'terminal-real', terminalId: 'terminal-real', status: 'running', exitCode: null, cols: 100, rows: 28,
      preset: 'claude', cwd: 'C:\\work', pid: 4100, startedAt: '2026-12-22T00:00:00.000Z', sessionId: 'session-a' }
    const service = {
      list: vi.fn(async () => ({ ok: true, value: [row] })), launch: vi.fn(), input: vi.fn(), resize: vi.fn(),
      close: vi.fn(), stream: vi.fn(),
    }
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      sessions: { list: sessions },
      get: (key: string) => ({ 'remote.nativeTerminals': service, layout, sidebarRight } as Record<string, any>)[key],
      slots: {
        register: vi.fn((options: any, component: any) => {
          const dispose = vi.fn()
          registrations.push({ options, component, dispose })
          return dispose
        }),
        inject: (_name: string, factory: () => any) => factory(),
      },
      effect: (setup: () => unknown, label?: string) => {
        disposers.set(label ?? '', setup() as () => unknown)
        return vi.fn()
      },
    }
    await applyPanel(ctx as any)
    await tick(20)
    const staticPanel = registrations.find(entry => entry.options.key === NATIVE_MAIN_PANEL_ID)
    const conversation = registrations.find(entry => entry.options.name === 'main' && entry.options.key === 'conversation')
    expect(staticPanel).toBeDefined()
    expect(conversation?.options).toEqual({ name: 'main', key: 'conversation', priority: -1 })
    expect(actualPanel.getSnapshot().activePanelId).toBeNull()
    expect(layout.selectPanel).not.toHaveBeenCalled()
    expect(sidebarRight.openTab).toHaveBeenCalledTimes(1)
    expect(sidebarRight.openTab).toHaveBeenCalledWith('files')
    expect(typeof conversation?.component).toBe('function')

    // Choosing the ordinary Agent preset removes only our shadow entry; the
    // shipped Conversation occupant below it becomes visible again.
    sessions.set(sessionsWith('session-a', { 'session-a': 'standard' }))
    await tick(20)
    expect(conversation?.dispose).toHaveBeenCalledTimes(1)
    expect(actualPanel.getSnapshot().activePanelId).toBeNull()
    expect(layout.selectPanel).not.toHaveBeenCalled()
    expect(sidebarRight.openTab).toHaveBeenCalledTimes(1)

    for (const dispose of [...disposers.values()].reverse()) {
      try { await dispose() } catch { /* cleanup is covered by the owning controller tests */ }
    }
  })
})
