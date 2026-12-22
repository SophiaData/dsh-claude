// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeMainWorkspace, NATIVE_MAIN_PANEL_ID } from '../src/main-workspace.js'
import { NATIVE_SESSION_CLI_OPTION_ID } from '../src/new-session-cli.js'
import { apply as applyPanel } from '../src/panel-mount.js'
import { mainWorkspaceCss } from '../src/main-workspace-style.js'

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

const sessions = {
  ids: ['session-a', 'session-b'],
  byId: {
    'session-a': { id: 'session-a', displayTitle: '终端布局实验', title: '终端布局实验', retainedBy: { mainView: 1 } },
    'session-b': { id: 'session-b', displayTitle: '发布检查', title: '发布检查', retainedBy: { recentViews: 1 } },
  },
}

describe('main-canvas terminal', () => {
  it('registers one public global main panel and its matching sidebar entry', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const remote = { list: vi.fn(), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), stream: vi.fn() }
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      get: (key: string) => key === 'remote.nativeTerminals' ? remote : undefined,
      slots: {
        register: (options: any, component: any) => { registrations.push({ options, component }); return component },
        inject: (_name: string, factory: () => any) => { factory(); return vi.fn() },
      },
      sidebarRightTabs: { register: vi.fn(() => vi.fn()) },
      effect: () => vi.fn(),
    }
    await applyPanel(ctx as any)
    const main = registrations.filter(entry => entry.options.name === 'main')
    const entry = registrations.filter(entry => entry.options.name === 'sidebar.panellist')
    expect(main).toHaveLength(1)
    expect(main[0]!.options).toEqual({ name: 'main', key: NATIVE_MAIN_PANEL_ID })
    const heroOptions = registrations.filter(entry => entry.options.name === 'conversation.hero.options')
    expect(heroOptions).toHaveLength(1)
    expect(heroOptions[0]!.options).toEqual({ name: 'conversation.hero.options', id: NATIVE_SESSION_CLI_OPTION_ID, order: 30 })
    expect(heroOptions[0]!.component).toBeTypeOf('function')
    expect(entry).toHaveLength(1)
    expect(entry[0]!.options).toMatchObject({ name: 'sidebar.panellist', id: NATIVE_MAIN_PANEL_ID, order: 30, label: '原生 CLI' })
    expect(entry[0]!.component).toBeTypeOf('function')
    expect(main[0]!.component).toBeTypeOf('function')
    expect(NATIVE_MAIN_PANEL_ID).not.toBe('conversation')
    // Registering a global main panel does not replace the built-in right side
    // or call any terminal or session mutation while the plugin is mounted.
    expect(registrations.filter(item => item.options.name === 'sidebar.right.pane.tab')).toHaveLength(1)
    for (const action of [remote.list, remote.launch, remote.input, remote.resize, remote.close, remote.stream]) expect(action).not.toHaveBeenCalled()
  })

  it('renders on the main canvas, follows the explicit session choice and only launches on a CLI click', async () => {
    const views: Record<string, ReturnType<typeof idleView>> = { 'session-a': idleView(), 'session-b': idleView() }
    const createNative = vi.fn((id: string) => views[id])
    const useSessions = (selector: (state: typeof sessions) => unknown) => selector(sessions)
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, { useSessions, createNative }))
      await tick(25)
    })
    expect(host.querySelector('main[data-native-cli-main="true"]')).not.toBeNull()
    expect(host.querySelector('[data-native-cli-page]')).toBeNull() // not the right-sidebar mounting wrapper
    const select = host.querySelector('select[aria-label="选择终端关联的会话"]') as HTMLSelectElement
    expect([...select.options].map(option => option.textContent)).toEqual(['终端布局实验', '发布检查'])
    expect(select.value).toBe('session-a')
    expect(createNative.mock.calls).toEqual([['session-a']])
    expect(views['session-a']!.refresh).toHaveBeenCalledTimes(1)
    expect(host.querySelectorAll('[data-native-cli-preset]')).toHaveLength(3)
    expect(host.querySelector('[data-native-cli-close]')).not.toBeNull()
    expect(host.querySelector('[data-native-cli-surface]')?.getAttribute('data-native-cli-phase')).toBe('idle')
    expect(host.querySelector('[data-native-cli-output]')?.textContent).toContain('尚无终端输出')
    expect(host.querySelector('[data-native-cli-output] .xterm')).toBeNull() // no emulator or launch before output
    expect(host.querySelector('.dsh-nm-foot')?.textContent).toContain('Enter 发送')
    expect(host.querySelector('.dsh-nm-foot')?.textContent).not.toContain('Ctrl+Enter') // not yet verified as a multiline key for real CLIs
    for (const action of [views['session-a']!.launch, views['session-a']!.input, views['session-a']!.resize, views['session-a']!.close, views['session-b']!.launch]) expect(action).not.toHaveBeenCalled()
    const claude = host.querySelector('[data-native-cli-preset="claude"]') as HTMLButtonElement
    expect(claude.textContent).toBe('Claude')
    await act(async () => { claude.click(); await tick(25) })
    expect(views['session-a']!.launch).toHaveBeenCalledTimes(1)
    expect(views['session-a']!.launch).toHaveBeenCalledWith('claude')
    expect(views['session-b']!.launch).not.toHaveBeenCalled()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, 'session-b')
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await tick(25)
    })
    expect(createNative).toHaveBeenLastCalledWith('session-b')
    expect(views['session-b']!.refresh).toHaveBeenCalledTimes(1)
    expect(views['session-b']!.launch).not.toHaveBeenCalled()
    expect(views['session-b']!.input).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('binds the real mainView-retained session by default instead of trusting list order', async () => {
    const viewList: Record<string, ReturnType<typeof idleView>> = {
      'session-a': idleView(), 'session-b': idleView(), 'session-c': idleView(),
    }
    const createNative = vi.fn((id: string) => viewList[id])
    const snapshot = {
      ids: ['session-a', 'session-b', 'session-c'],
      byId: {
        'session-a': { id: 'session-a', displayTitle: '最近浏览', retainedBy: { recentViews: 1 } },
        'session-b': { id: 'session-b', displayTitle: '正在继续的会话', retainedBy: { recentViews: 1, mainView: 1 } },
        'session-c': { id: 'session-c', displayTitle: '另一个会话', retainedBy: {} },
      },
    }
    const useSessions = (selector: (state: typeof snapshot) => unknown) => selector(snapshot)
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, { useSessions, createNative }))
      await tick(25)
    })
    const select = host.querySelector('select[aria-label="选择终端关联的会话"]') as HTMLSelectElement
    expect(select.value).toBe('session-b')
    expect(createNative.mock.calls).toEqual([['session-b']])
    expect(viewList['session-b']!.refresh).toHaveBeenCalledTimes(1)
    expect(viewList['session-a']!.refresh).not.toHaveBeenCalled()
    expect(viewList['session-c']!.refresh).not.toHaveBeenCalled()
    for (const v of Object.values(viewList)) expect(v.launch).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('shows an honest empty state when no real session is available and never invokes launch', async () => {
    const createNative = vi.fn()
    const useSessions = (selector: (state: { ids: string[]; byId: object }) => unknown) => selector({ ids: [], byId: {} })
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await act(async () => {
      root.render(React.createElement(NativeMainWorkspace, { useSessions, createNative }))
      await tick(20)
    })
    expect(host.querySelector('[data-native-cli-main]')?.textContent).toContain('先打开一个项目会话')
    expect(host.querySelector('[data-native-cli-preset]')).toBeNull()
    expect(createNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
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
  it('keeps lease factories stable, keys blank-session options and reports navigation and layout failures', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const remote = { list: vi.fn(), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), stream: vi.fn() }
    const layout = { selectPanel: vi.fn(() => false) }
    const sidebarRight = { mounted: { getSnapshot: vi.fn(() => 'session-other') }, openTab: vi.fn() }
    const uiWorkspace = { openSession: vi.fn(async () => { throw new Error('navigation rejected') }) }
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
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
    expect(heroA.props.openNative()).toBe(false)
    expect(layout.selectPanel).toHaveBeenCalledWith(NATIVE_MAIN_PANEL_ID)
    expect(await first.props.openRelatedSession('session-other')).toBe('无法打开所属会话，请先从 DSH 会话列表选择')
    expect(uiWorkspace.openSession).toHaveBeenCalledWith('session-other')
    expect(sidebarRight.mounted.getSnapshot).not.toHaveBeenCalled()
    expect(sidebarRight.openTab).not.toHaveBeenCalled()
  })

  it('returns a callable no-op unsubscribe from a retired mount proxy', async () => {
    const registrations: Array<{ options: any; component: any }> = []
    const disposers = new Map<string, () => unknown>()
    const remote = { list: vi.fn(), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), stream: vi.fn() }
    const ctx = {
      remote: { $mount: vi.fn(async () => vi.fn()) },
      get: (key: string) => key === 'remote.nativeTerminals' ? remote : undefined,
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
