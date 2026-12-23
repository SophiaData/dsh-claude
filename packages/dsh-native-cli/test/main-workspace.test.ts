// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeMainWorkspace, NATIVE_MAIN_PANEL_ID } from '../src/main-workspace.js'
import { apply as applyPanel } from '../src/panel-mount.js'
import { mainWorkspaceCss } from '../src/main-workspace-style.js'
import { createNativePresetFailures } from '../src/preset-cli-driver.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
let host: HTMLDivElement | undefined
afterEach(async () => {
  if (host) await act(async () => { host?.remove() })
  host = undefined
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

function idleView() {
  const state = { phase: 'idle', text: '', renderEpoch: 0, outputRevision: 0, cols: null, rows: null,
    error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
  return {
    getSnapshot: () => state, subscribe: () => () => {}, readOutput: () => undefined,
    refresh: vi.fn(async () => {}), launch: vi.fn(async () => {}), input: vi.fn(async () => {}),
    resize: vi.fn(async () => {}), close: vi.fn(async () => {}), dispose: vi.fn(),
  }
}

function observable<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next: T) { value = next; for (const listener of [...listeners]) listener() },
  }
}

function sessionStore(mainId: string | null = 'session-a') {
  return observable({
    ids: ['session-a', 'session-b'],
    byId: {
      'session-a': { id: 'session-a', displayTitle: '终端布局实验', title: '终端布局实验', retainedBy: mainId === 'session-a' ? { mainView: 1 } : {} },
      'session-b': { id: 'session-b', displayTitle: '发布检查', title: '发布检查', retainedBy: mainId === 'session-b' ? { mainView: 1 } : {} },
    } as Record<string, any>,
  })
}

function panelLayout(activePanelId: string | null = null) {
  const panelInfo = observable({ activePanelId })
  return { panelInfo, selectPanel: vi.fn((id: string | null) => { panelInfo.set({ activePanelId: id }) }) }
}

function useStore<T>(store: { getSnapshot: () => T; subscribe: (listener: () => void) => () => void }) {
  return function useSelector(selector: (value: T) => unknown) {
    return React.useSyncExternalStore(store.subscribe, () => selector(store.getSnapshot()))
  }
}

function idleRemote() {
  return { list: vi.fn(async () => []), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), stream: vi.fn() }
}

describe('main-canvas terminal', () => {
  it('registers only the session-content main panel, with no CLI picker or sidebar entry', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const remote = idleRemote()
    const session = sessionStore()
    const layout = panelLayout()
    const sidebarRightTabs = { register: vi.fn() }
    const disposers: Array<() => unknown> = []
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      sessions: { list: session },
      get: (key: string) => ({
        'remote.nativeTerminals': remote, layout,
      } as Record<string, any>)[key],
      slots: {
        register: (options: any, component: any) => { registrations.push({ options, component }); return component },
        inject: (_name: string, factory: () => any) => { factory(); return vi.fn() },
      },
      sidebarRightTabs,
      effect: (setup: () => unknown) => { const stop = setup(); if (typeof stop === 'function') disposers.push(stop as () => unknown); return vi.fn() },
    }
    await applyPanel(ctx as any)
    try {
      const main = registrations.filter(entry => entry.options.name === 'main')
      expect(main).toHaveLength(1)
      expect(main[0]!.options).toEqual({ name: 'main', key: NATIVE_MAIN_PANEL_ID })
      expect(registrations.map(entry => entry.options.name)).toEqual(['main'])
      expect(sidebarRightTabs.register).not.toHaveBeenCalled()
      expect(main[0]!.component).toBeTypeOf('function')
      expect(NATIVE_MAIN_PANEL_ID).not.toBe('conversation')
      for (const action of [remote.launch, remote.input, remote.resize, remote.close, remote.stream]) expect(action).not.toHaveBeenCalled()
      expect(layout.selectPanel).not.toHaveBeenCalled()
    } finally {
      for (const stop of disposers.reverse()) await stop()
    }
  })

  it('renders only the selected session’s bare terminal surface, without heading, footer, picker or launch controls', async () => {
    const views: Record<string, ReturnType<typeof idleView>> = { 'session-a': idleView(), 'session-b': idleView() }
    const createNative = vi.fn((id: string) => views[id])
    const store = sessionStore('session-a')
    const useSessions = useStore(store)
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, { useSessions, createNative }))
      await tick(25)
    })
    expect(host.querySelector('main[data-native-cli-main="true"]')).not.toBeNull()
    expect(host.querySelector('[data-native-cli-main]')?.getAttribute('data-native-cli-session')).toBe('session-a')
    expect(host.querySelector('h1, header, footer')).toBeNull()
    expect(host.querySelector('select[aria-label="选择终端关联的会话"]')).toBeNull()
    expect(host.querySelector('[data-native-cli-page]')).toBeNull() // not the right-sidebar mounting wrapper
    expect(createNative.mock.calls).toEqual([['session-a']])
    expect(views['session-a']!.refresh).toHaveBeenCalledTimes(1)
    expect(host.querySelectorAll('[data-native-cli-preset]')).toHaveLength(0)
    expect(host.querySelector('[data-native-cli-panel]')?.getAttribute('data-native-cli-session-owned')).toBe('true')
    expect(host.querySelector('[data-native-cli-native-surface="true"]')).not.toBeNull()
    expect(host.querySelector('[data-native-cli-close]')).toBeNull()
    expect(host.querySelector('[data-native-cli-keymode]')).toBeNull()
    expect(host.querySelector('[data-native-cli-fit]')).toBeNull()
    for (const action of [views['session-a']!.launch, views['session-a']!.input, views['session-a']!.resize, views['session-a']!.close, views['session-b']!.launch]) expect(action).not.toHaveBeenCalled()

    await act(async () => { store.set(sessionStore('session-b').getSnapshot()); await tick(25) })
    expect(host.querySelector('[data-native-cli-main]')?.getAttribute('data-native-cli-session')).toBe('session-b')
    expect(createNative).toHaveBeenLastCalledWith('session-b')
    expect(views['session-b']!.refresh).toHaveBeenCalledTimes(1)
    expect(views['session-b']!.launch).not.toHaveBeenCalled()
    expect(views['session-b']!.input).not.toHaveBeenCalled()
    expect(host.querySelectorAll('[data-native-cli-preset]')).toHaveLength(0)
    await act(async () => root.unmount())
  })

  it('renders nothing and never guesses a first session when the Workspace has no main view', async () => {
    const createNative = vi.fn()
    const useSessions = useStore(sessionStore(null))
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, { useSessions, createNative }))
      await tick(20)
    })
    expect(host.innerHTML).toBe('')
    expect(createNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('shows only the current session and preset failure, preserves other sessions and retries explicitly', async () => {
    const base = sessionStore().getSnapshot()
    const choices = {
      'a-claude': { 'session-a': 'native-cli-claude', 'session-b': 'native-cli-codex' },
      'a-codex': { 'session-a': 'native-cli-codex', 'session-b': 'native-cli-codex' },
      'b-codex': { 'session-a': 'native-cli-claude', 'session-b': 'native-cli-codex' },
    }
    const view = (mainId: string, presets: Record<string, string>) => ({
      ...base,
      byId: Object.fromEntries(Object.entries(base.byId).map(([id, row]: [string, any]) => [id, {
        ...row, retainedBy: id === mainId ? { mainView: 1 } : {}, projectionValues: { agentPreset: presets[id] },
      }])),
    })
    const store = observable(view('session-a', choices['a-claude']))
    const failures = createNativePresetFailures()
    const retryTransition = vi.fn()
    const createNative = vi.fn(() => idleView())
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, {
        useSessions: useStore(store), createNative, failures, retryTransition,
      }))
      await tick(25)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')).toBeNull()
    expect(host.querySelector('[data-native-cli-native-surface="true"]')).not.toBeNull()
    await act(async () => {
      failures.report({ sessionId: 'session-a', preset: 'claude', message: '原生 CLI 未能确认旧终端回收', detail: 'close confirmation failed' })
      await tick(20)
    })
    const alert = host.querySelector('[role="alert"][data-native-cli-transition-error]')
    expect(alert?.textContent).toContain('原生 CLI 未能确认旧终端回收')
    expect(alert?.textContent).toContain('close confirmation failed')
    expect(alert?.textContent).toContain('旧终端不会被新进程覆盖')
    expect(host.querySelector('[data-native-cli-native-surface]')).toBeNull()
    expect(host.querySelector('[data-native-cli-retry-transition]')).not.toBeNull()
    await act(async () => {
      (host!.querySelector('[data-native-cli-retry-transition]') as HTMLButtonElement).click()
      await tick(20)
    })
    expect(retryTransition).toHaveBeenCalledTimes(1)
    // Another selected preset on the same Session does not inherit the old error.
    await act(async () => {
      store.set(view('session-a', choices['a-codex'])); await tick(20)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')).toBeNull()
    expect(host.querySelector('[data-native-cli-native-surface="true"]')).not.toBeNull()
    // Returning to the failed preset exposes its still-pending retry, and a
    // failure in another Session does not overwrite the first one.
    await act(async () => {
      store.set(view('session-a', choices['a-claude']))
      failures.report({ sessionId: 'session-b', preset: 'codex', message: 'Codex session failed', detail: 'other detail' })
      await tick(20)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')?.textContent).toContain('原生 CLI 未能确认旧终端回收')
    expect(host.querySelector('[data-native-cli-transition-error]')?.textContent).not.toContain('Codex session failed')
    await act(async () => {
      store.set(view('session-b', choices['b-codex'])); await tick(20)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')?.textContent).toContain('Codex session failed')
    expect(failures.getSnapshot('session-a')?.detail).toBe('close confirmation failed')
    await act(async () => {
      store.set(view('session-a', choices['a-claude'])); await tick(20)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')?.textContent).toContain('原生 CLI 未能确认旧终端回收')
    await act(async () => {
      failures.clear('session-a'); await tick(20)
    })
    expect(host.querySelector('[data-native-cli-transition-error]')).toBeNull()
    expect(host.querySelector('[data-native-cli-native-surface="true"]')).not.toBeNull()
    expect(failures.getSnapshot('session-b')?.detail).toBe('other detail')
    await act(async () => root.unmount())
  })

  it('fills the main content area with the terminal, without legacy cards, toolbars or footer', () => {
    const declarations = (selector: string) => {
      const start = mainWorkspaceCss.indexOf(`${selector} {`)
      expect(start).toBeGreaterThanOrEqual(0)
      const open = mainWorkspaceCss.indexOf('{', start)
      return mainWorkspaceCss.slice(open + 1, mainWorkspaceCss.indexOf('}', open))
    }
    expect(declarations('.dsh-nm')).toMatch(/height:\s*100%/)
    expect(declarations('.dsh-nm')).toMatch(/overflow:\s*hidden/)
    expect(declarations('.dsh-nm [data-native-cli-output]')).toMatch(/flex:\s*1 1 auto/)
    const output = declarations('.dsh-nm [data-native-cli-output]')
    expect(output).toMatch(/flex:\s*1 1 auto/)
    expect(output).toMatch(/min-height:\s*0\s*!important/)
    expect(output).toMatch(/overflow:\s*hidden\s*!important/)
    // FitAddon measures the emulator parent; the native surface must not charge
    // padding/rows to an outer wrapper while clipping the fitted terminal.
    expect(output).toMatch(/padding:\s*0\s*!important/)
    expect(mainWorkspaceCss).not.toContain('.dsh-nm-header')
    expect(mainWorkspaceCss).not.toContain('[data-native-cli-preset]')
    expect(mainWorkspaceCss).not.toContain('.dsh-nm-foot')
    // Keep a paused/running error visible even though the healthy status line
    // would otherwise compete with the native CLI's own header.
    expect(mainWorkspaceCss).toContain('data-native-cli-phase="running"]:not([data-native-cli-input-paused="true"]) > [role="status"]')
    expect(mainWorkspaceCss).toContain('data-native-cli-input-paused="true"] > [role="status"] { color: #f5c276')
  })
})

describe('native CLI slot wiring', () => {
  it('returns a callable no-op unsubscribe from a retired mount proxy', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const disposers = new Map<string, () => unknown>()
    const remote = idleRemote()
    const session = sessionStore()
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      sessions: { list: session },
      get: (key: string) => key === 'remote.nativeTerminals' ? remote : key === 'layout' ? panelLayout() : undefined,
      slots: {
        register: (options: any, component: any) => { registrations.push({ options, component }); return component },
        inject: (_name: string, factory: () => any) => { factory(); return vi.fn() },
      },
      effect: (setup: () => unknown, label?: string) => {
        disposers.set(label ?? '', setup() as () => unknown)
        return vi.fn()
      },
    }
    await applyPanel(ctx as any)
    const main = registrations.find(entry => entry.options.name === 'main')!.component
    const createNative = main({}).props.createNative
    const stale = createNative('session-a')
    const retire = disposers.get('native-cli: drop view leases')
    expect(retire).toBeTypeOf('function')
    await retire!()
    const unsubscribe = stale.subscribe(() => {})
    expect(unsubscribe).toBeTypeOf('function')
    expect(() => unsubscribe()).not.toThrow()
    expect(stale.getSnapshot()).toBeUndefined()
  })
})
