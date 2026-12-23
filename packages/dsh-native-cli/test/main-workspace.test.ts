// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeMainWorkspace, NATIVE_MAIN_PANEL_ID } from '../src/main-workspace.js'
import { NATIVE_SESSION_CLI_OPTION_ID } from '../src/new-session-cli.js'
import { apply as applyPanel } from '../src/panel-mount.js'
import { mainWorkspaceCss } from '../src/main-workspace-style.js'
import { NativeTerminalTab } from '../src/panel.js'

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
  it('registers a session-owned main view and the New Session option without a sidebar entry or eager launch', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const remote = idleRemote()
    const session = sessionStore()
    const layout = panelLayout()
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
      sidebarRightTabs: { register: vi.fn(() => vi.fn()) },
      effect: (setup: () => unknown) => { const stop = setup(); if (typeof stop === 'function') disposers.push(stop as () => unknown); return vi.fn() },
    }
    await applyPanel(ctx as any)
    try {
      const main = registrations.filter(entry => entry.options.name === 'main')
      const heroOptions = registrations.filter(entry => entry.options.name === 'conversation.hero.options')
      expect(main).toHaveLength(1)
      expect(main[0]!.options).toEqual({ name: 'main', key: NATIVE_MAIN_PANEL_ID })
      expect(heroOptions).toHaveLength(1)
      expect(heroOptions[0]!.options).toEqual({ name: 'conversation.hero.options', id: NATIVE_SESSION_CLI_OPTION_ID, order: 30 })
      expect(heroOptions[0]!.component).toBeTypeOf('function')
      expect(registrations.filter(entry => entry.options.name === 'sidebar.panellist')).toHaveLength(0)
      expect(registrations.filter(entry => entry.options.name === 'sidebar.right.pane.tab')).toHaveLength(1)
      expect(main[0]!.component).toBeTypeOf('function')
      expect(NATIVE_MAIN_PANEL_ID).not.toBe('conversation')
      for (const action of [remote.launch, remote.input, remote.resize, remote.close, remote.stream]) expect(action).not.toHaveBeenCalled()
      expect(layout.selectPanel).not.toHaveBeenCalled()
    } finally {
      for (const stop of disposers.reverse()) await stop()
    }
  })

  it('renders only the selected session’s terminal with no session picker or new launch controls', async () => {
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
    expect(host.querySelector('h1')?.textContent).toBe('终端布局实验')
    expect(host.querySelector('select[aria-label="选择终端关联的会话"]')).toBeNull()
    expect(host.querySelector('[data-native-cli-page]')).toBeNull() // not the right-sidebar mounting wrapper
    expect(createNative.mock.calls).toEqual([['session-a']])
    expect(views['session-a']!.refresh).toHaveBeenCalledTimes(1)
    expect(host.querySelectorAll('[data-native-cli-preset]')).toHaveLength(0)
    expect(host.querySelector('[data-native-cli-panel]')?.getAttribute('data-native-cli-session-owned')).toBe('true')
    expect(host.querySelector('[data-native-cli-close]')).not.toBeNull()
    expect(host.querySelector('.dsh-nm-foot')?.textContent).toContain('输入仅发送到此会话的原生终端')
    for (const action of [views['session-a']!.launch, views['session-a']!.input, views['session-a']!.resize, views['session-a']!.close, views['session-b']!.launch]) expect(action).not.toHaveBeenCalled()

    await act(async () => { store.set(sessionStore('session-b').getSnapshot()); await tick(25) })
    expect(host.querySelector('h1')?.textContent).toBe('发布检查')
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

  it('keeps the session-scoped alternate dock view-only; choosing a CLI belongs to New Session', async () => {
    const view = idleView()
    const createNative = vi.fn(() => view)
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeTerminalTab, { sessionId: 'session-a', createNative }))
      await tick(25)
    })
    expect(createNative).toHaveBeenCalledWith('session-a')
    expect(view.refresh).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-native-cli-close]')).not.toBeNull()
    expect(host.querySelectorAll('[data-native-cli-preset]')).toHaveLength(0)
    expect(view.launch).not.toHaveBeenCalled()
    await act(async () => root.unmount())
    expect(view.dispose).toHaveBeenCalledTimes(1)
  })

  it('keeps the main canvas bounded while its inner terminal output owns short-viewport scrolling', () => {
    const declarations = (selector: string) => {
      const start = mainWorkspaceCss.indexOf(`${selector} {`)
      expect(start).toBeGreaterThanOrEqual(0)
      const open = mainWorkspaceCss.indexOf('{', start)
      return mainWorkspaceCss.slice(open + 1, mainWorkspaceCss.indexOf('}', open))
    }
    expect(declarations('.dsh-nm')).toMatch(/height:\s*100%/)
    expect(declarations('.dsh-nm')).toMatch(/overflow:\s*hidden/)
    expect(declarations('.dsh-nm [data-native-cli-surface]')).toMatch(/height:\s*100%/)
    expect(declarations('.dsh-nm [data-native-cli-surface]')).toMatch(/overflow:\s*hidden/)
    expect(mainWorkspaceCss).toContain('.dsh-nm [data-native-cli-session-owned="true"] > div { grid-template-rows: 38px auto minmax(0, 1fr); }')
    // The shared sidebar output has an inline 220px floor. Only the bounded
    // main-canvas output overrides that floor and becomes a real scrollport;
    // normal-height layouts still show every confirmed row without scrolling.
    const output = declarations('.dsh-nm [data-native-cli-output]')
    expect(output).toMatch(/flex:\s*1 1 auto/)
    expect(output).toMatch(/min-height:\s*0\s*!important/)
    expect(output).toMatch(/overflow:\s*auto\s*!important/)
  })
})

describe('native CLI slot wiring', () => {
  it('opens only the exact new session’s terminal, keeps lease factories stable and reports navigation failures', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const remote = idleRemote()
    const layout = panelLayout()
    const sessions = { list: sessionStore('session-a') }
    const sidebarRight = { mounted: { getSnapshot: vi.fn(() => 'session-other') }, openTab: vi.fn() }
    const uiWorkspace = { openSession: vi.fn(async () => { throw new Error('navigation rejected') }) }
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      sessions,
      get: (key: string) => ({
        'remote.nativeTerminals': remote, layout, sidebarRight, uiWorkspace,
      } as Record<string, any>)[key],
      slots: {
        register: (options: any, component: any) => { registrations.push({ options, component }); return component },
        inject: (_name: string, factory: () => any) => { factory(); return vi.fn() },
      },
      sidebarRightTabs: { register: vi.fn(() => vi.fn()) },
      effect: () => vi.fn(),
    }
    await applyPanel(ctx as any)
    const tab = registrations.find(entry => entry.options.name === 'sidebar.right.pane.tab')!.component
    const first = tab({ nativeSessionId: 'session-a' })
    const second = tab({ nativeSessionId: 'session-a' })
    expect(first.props.observeTerminal).toBeTypeOf('function')
    expect(first.props.controlTerminal).toBeTypeOf('function')
    expect(first.props.observeTerminal).toBe(second.props.observeTerminal)
    expect(first.props.controlTerminal).toBe(second.props.controlTerminal)
    const hero = registrations.find(entry => entry.options.name === 'conversation.hero.options')!.component
    const heroA = hero({ sessionId: 'session-a' })
    const heroB = hero({ sessionId: 'session-b' })
    expect(heroA.key).toBe('session-a')
    expect(heroB.key).toBe('session-b')
    expect(heroA.props.openNative()).toBe(true)
    expect(layout.selectPanel).toHaveBeenCalledWith(NATIVE_MAIN_PANEL_ID)
    expect(await first.props.openRelatedSession('session-other')).toBe('无法打开所属会话，请先从 DSH 会话列表选择')
    expect(uiWorkspace.openSession).toHaveBeenCalledWith('session-other')
    expect(sidebarRight.mounted.getSnapshot).not.toHaveBeenCalled()
    expect(sidebarRight.openTab).not.toHaveBeenCalled()
  })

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
      sidebarRightTabs: { register: vi.fn(() => vi.fn()) },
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
