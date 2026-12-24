// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { Terminal } from '@xterm/xterm'
import { NativeCliDock, NativeTerminalTab } from '../src/panel.js'
import { apply as applyPanel } from '../src/panel-mount.js'
import { nativeInventoryState } from '../src/inventory-core.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
let host: HTMLDivElement | undefined
afterEach(async () => {
  if (host) await act(async () => { host?.remove() })
  host = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'clipboard')
})

function installClipboard(clipboard: { writeText?: (text: string) => Promise<void>; readText?: () => Promise<string> }) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
}

function makeView() {
  let log = ''
  let base = 0
  let state: any = {
    phase: 'running', text: '', renderEpoch: 1, outputRevision: 0, cols: 100, rows: 28,
    error: null, inputPaused: false, inputError: null, resizeError: null, snapshotBytes: 0, exitCode: null,
  }
  const listeners = new Set<() => void>()
  const view = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state,
    readOutput(requestedEpoch: number, offset: number | null) {
      if (!Number.isInteger(requestedEpoch) || requestedEpoch !== state.renderEpoch) {
        return { epoch: state.renderEpoch, reset: true, offset: base, end: log.length, text: log.slice(base), truncated: base > 0 }
      }
      const valid = offset !== null && offset >= base && offset <= log.length
      const from = valid ? offset as number : base
      return { epoch: state.renderEpoch, reset: offset === null || !valid, offset: from, end: log.length, text: log.slice(from), truncated: offset === null ? base > 0 : !valid }
    },
    launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), dispose: vi.fn(),
  }
  const publish = async (patch: { append?: string; discard?: string; renderEpoch?: number; cols?: number; rows?: number; inputPaused?: boolean }) => {
    const { append = '', discard = '', ...rest } = patch
    if (rest.renderEpoch !== undefined && rest.renderEpoch !== state.renderEpoch) { log = ''; base = 0 }
    if (discard) { log += discard; base = log.length }
    if (append) log += append
    state = {
      ...state, ...rest, text: (state.text + append).slice(-262144),
      outputRevision: state.outputRevision + (append || discard ? 1 : 0),
    }
    await act(async () => { for (const listener of listeners) listener(); await tick(20) })
  }
  return { view, publish, state: () => state }
}

async function mountScreen(extraProps: Record<string, unknown> = {}) {
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const first = makeView()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => ({
    matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
  })) })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: (value: string) => ({ width: value.length * 7 }) } as any)
  const render = async (sessionId: string, view: any) => {
    await act(async () => {
      root.render(React.createElement(React.StrictMode, null,
        React.createElement(NativeCliDock, { sessionId, parentView: view, initialOpen: true, ...extraProps })))
    })
  }
  await render('s', first.view)
  return { ...first, root, render }
}

it('replays the journal across StrictMode, appends later revisions and follows only confirmed dimensions', async () => {
  const { view, publish, root } = await mountScreen()
  const output = () => host!.querySelector('[data-native-cli-output]')!
  const rows = () => [...output().querySelectorAll('.xterm-rows>div')].map(row => row.textContent ?? '').join('\n')
  await publish({ append: '\x1b[2J\x1b[H\x1b[32mHello\x1b[0m' })
  await vi.waitFor(() => expect(rows()).toContain('Hello'), { timeout: 2500 })
  expect(output().querySelectorAll('.xterm-rows>div').length).toBe(28)
  expect(rows()).not.toContain('\x1b')
  expect(view.input).not.toHaveBeenCalled()
  const helper = output().querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  expect(helper.tabIndex).toBe(-1)
  helper.focus()
  for (const shiftKey of [false, true]) {
    const tab = new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 9, shiftKey, bubbles: true, cancelable: true })
    helper.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
  }
  expect(view.input).not.toHaveBeenCalled()

  await publish({ append: '\r\nlater' })
  await vi.waitFor(() => expect(rows()).toContain('later'), { timeout: 2500 })
  expect(rows()).toContain('Hello')
  expect(view.input).not.toHaveBeenCalled()

  await publish({ cols: 79, rows: 23 })
  await vi.waitFor(() => expect(output().querySelectorAll('.xterm-rows>div').length).toBe(23), { timeout: 2500 })
  expect(view.resize).not.toHaveBeenCalled()
  await publish({ renderEpoch: 2, append: 'rewritten' })
  await vi.waitFor(() => expect(rows()).toContain('rewritten'), { timeout: 2500 })
  expect(rows()).not.toContain('later')
  expect(output().querySelector('[data-native-cli-render-notice]')).toBeNull()
  await act(async () => root.unmount())
  expect(host.querySelector('.xterm')).toBeNull()
})

it('forwards keys typed in the bare native xterm surface to this Session and stops while input is paused', async () => {
  const { view, publish, root } = await mountScreen({ nativeSurface: true })
  await publish({ append: '\x1b[2J\x1b[H> ' })
  expect(host!.querySelector('[data-native-cli-native-surface="true"]')).not.toBeNull()
  expect(host!.querySelector('h1, header, footer, [data-native-cli-close], [data-native-cli-keymode], [data-native-cli-fit]')).toBeNull()
  const helper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  expect(helper.tabIndex).toBe(0)
  expect(document.activeElement).toBe(helper)
  const send = (type: 'keydown' | 'keypress' | 'keyup', init: KeyboardEventInit & { which?: number }) =>
    helper.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }))
  send('keydown', { key: 'a', code: 'KeyA', keyCode: 65, which: 65 })
  send('keypress', { key: 'a', code: 'KeyA', keyCode: 97, charCode: 97, which: 97 })
  send('keyup', { key: 'a', code: 'KeyA', keyCode: 65, which: 65 })
  await vi.waitFor(() => expect(view.input).toHaveBeenLastCalledWith('a'))
  send('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 })
  send('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 })
  await vi.waitFor(() => expect(view.input).toHaveBeenLastCalledWith('\r'))
  const written = view.input.mock.calls.length
  await publish({ inputPaused: true })
  send('keydown', { key: 'b', code: 'KeyB', keyCode: 66, which: 66 })
  send('keypress', { key: 'b', code: 'KeyB', keyCode: 98, charCode: 98, which: 98 })
  send('keyup', { key: 'b', code: 'KeyB', keyCode: 66, which: 66 })
  await tick(20)
  expect(view.input).toHaveBeenCalledTimes(written)
  await act(async () => root.unmount())
})

it('uses a new read-only screen when the Dock switches to another session with the same epoch and a lower revision', async () => {
  const { render, publish, root, state } = await mountScreen()
  const output = () => host!.querySelector('[data-native-cli-output]')!
  const rows = () => [...output().querySelectorAll('.xterm-rows>div')].map(row => row.textContent ?? '').join('\n')
  await publish({ append: '\x1b[2J\x1b[HA-' })
  await publish({ append: 'only' })
  await vi.waitFor(() => expect(rows()).toContain('A-only'), { timeout: 2500 })
  const b = makeView()
  await b.publish({ append: '\x1b[2J\x1b[HB-only', cols: 80, rows: 24 })
  expect(b.state().renderEpoch).toBe(1)
  expect(b.state().outputRevision).toBeLessThan(state().outputRevision)
  await render('other-session', b.view)
  await vi.waitFor(() => expect(rows()).toContain('B-only'), { timeout: 2500 })
  expect(rows()).not.toContain('A-only')
  expect(output().querySelectorAll('.xterm-rows>div').length).toBe(24)
  expect(b.view.input).not.toHaveBeenCalled()
  await act(async () => root.unmount())
})

it('rebuilds after a replay gap and keeps its visible warning outside the scrollable terminal area', async () => {
  const { view, publish, root } = await mountScreen()
  const output = () => host!.querySelector('[data-native-cli-output]') as HTMLElement
  const rows = () => [...output().querySelectorAll('.xterm-rows>div')].map(row => row.textContent ?? '').join('\n')
  await publish({ append: '\x1b[2J\x1b[Hold-screen' })
  await vi.waitFor(() => expect(rows()).toContain('old-screen'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-render-notice]')).toBeNull()
  // These discarded bytes and the screen rebuild arrive together, so the
  // reader's old offset is genuinely behind what the view can replay.
  await publish({ discard: 'evicted-output', append: '\x1b[2J\x1b[HRecovered' })
  await vi.waitFor(() => expect(rows()).toContain('Recovered'), { timeout: 2500 })
  expect(rows()).not.toContain('old-screen')
  expect(output().querySelector('[data-native-cli-render-notice]')).toBeNull()
  await vi.waitFor(() => expect(host.querySelector('[data-native-cli-render-notice]')).not.toBeNull(), { timeout: 2500 })
  const warning = host.querySelector('[data-native-cli-render-notice]') as HTMLElement
  expect(warning.textContent).toContain('只读回放缺少较早的终端输出')
  expect(warning.textContent).not.toContain('宿主持有')
  expect(output().contains(warning)).toBe(false)
  expect(warning.parentElement).toBe(output().parentElement)
  // Grow to the confirmed 100x28 grid instead of clipping the bottom prompt
  // rows. No inner height cap: xterm consumes wheel events, so a nested
  // vertical scroller would strand its bottom rows on short windows.
  expect(getComputedStyle(output()).overflow).toBe('auto')
  expect(output().style.height).toBe('auto')
  expect(output().style.maxHeight).toBe('')
  expect(output().querySelectorAll('.xterm')).toHaveLength(1)
  expect(view.input).not.toHaveBeenCalled()
  await publish({ renderEpoch: 2, append: '\x1b[2J\x1b[HFresh-session-state' })
  await vi.waitFor(() => expect(rows()).toContain('Fresh-session-state'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-render-notice]')).toBeNull()
  await act(async () => root.unmount())
})

it('keeps a real lease subscribed through StrictMode and collapse during a pending launch', async () => {
  let resolveLaunch!: (result: unknown) => void
  const queue: unknown[] = []
  let wake: ((result: IteratorResult<unknown>) => void) | undefined
  const push = (value: unknown) => {
    if (wake) { const resume = wake; wake = undefined; resume({ done: false, value }) }
    else queue.push(value)
  }
  const iterator = {
    next: () => queue.length ? Promise.resolve({ done: false as const, value: queue.shift() })
      : new Promise<IteratorResult<unknown>>(resolve => { wake = resolve }),
    return: vi.fn(() => Promise.resolve({ done: true as const, value: undefined })),
  }
  const handle = { [Symbol.asyncIterator]: () => iterator, dispose: vi.fn() }
  const row = {
    id: 'terminal-real-lease', terminalId: 'terminal-real-lease', status: 'running', exitCode: null, cols: 100, rows: 28,
    preset: 'claude', cwd: 'C:\\work', pid: 4100, startedAt: '2026-12-22T00:00:00.000Z', sessionId: 'session-real-lease',
  }
  const otherRow = { ...row, id: 'terminal-other', terminalId: 'terminal-other', sessionId: 'session-other',
    preset: 'codex', cwd: 'C:\\other-work', pid: 4200 }
  let launchAccepted = false
  const service = {
    list: vi.fn(async (request: { sessionId?: string } = {}) => ({ ok: true, value: request.sessionId ? []
      : [otherRow, ...(launchAccepted ? [row] : [])] })),
    launch: vi.fn(() => new Promise(resolve => { resolveLaunch = resolve })),
    input: vi.fn(async () => ({ ok: false, error: { message: 'write rejected by Host' } })), resize: vi.fn(async () => ({ ok: true, value: undefined })),
    close: vi.fn(async () => ({ ok: true, value: { exitCode: 0 } })), stream: vi.fn(() => handle),
  }
  // Exercise the reusable dock's StrictMode lease and collapse behavior with
  // the real controller factory from the main-canvas registration. This wrapper
  // is test-only: no right-dock slot/guide is registered by the plugin.
  const registrations: Array<{ options: any; component: any }> = []
  let activePanelId: string | null = null
  const layout = {
    panelInfo: { getSnapshot: () => ({ activePanelId }), subscribe: () => () => {} },
    selectPanel: vi.fn((panelId: string | null) => { activePanelId = panelId }),
  }
  const ctx = {
    remote: { $mount: vi.fn(async () => vi.fn()) },
    sessions: { list: { getSnapshot: () => ({
      ids: ['session-real-lease'], byId: { 'session-real-lease': {
        blank: false, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'native-cli-claude' },
      } },
    }), subscribe: () => () => {} } },
    get: (key: string) => key === 'remote.nativeTerminals' ? service : key === 'layout' ? layout : undefined,
    slots: {
      register: (options: any, component: any) => { registrations.push({ options, component }); return component },
      inject: (_name: string, factory: () => any) => { factory(); return vi.fn() },
    },
    effect: () => vi.fn(),
  }
  await applyPanel(ctx as any)
  const mainProps = registrations.find(entry => entry.options.name === 'main')!.component({}).props
  // Reuse the real main factory directly below; the plugin registers no
  // separate launcher or hero entry any more.
  expect(registrations.filter(entry => entry.options.name !== 'main')).toHaveLength(0)
  const TabComponent = (props: any) => React.createElement(NativeTerminalTab, {
    ...mainProps, sessionId: props.nativeSessionId,
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => ({
    matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
  })) })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: (value: string) => ({ width: value.length * 7 }) } as any)
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(TabComponent, { nativeSessionId: 'session-real-lease' })))
    await tick(20)
  })
  // Effect replay must leave the panel subscribed through its new real lease.
  const launch = [...host.querySelectorAll('button')].find(button => button.textContent === 'Claude') as HTMLButtonElement
  expect(launch).toBeTruthy()
  await act(async () => { launch.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(30) })
  expect(service.launch).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-row="terminal-other"]')?.textContent)
    .toContain('Codex · PID 4200 · 运行中 · 100 × 28 · 其他已归属会话'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory-current="true"]')).toBeNull()
  // The internal dock is not registered with a host navigation service here.
  expect(host.querySelector('[data-native-cli-inventory-open]')).toBeNull()
  expect(service.input).not.toHaveBeenCalled()
  expect(service.close).not.toHaveBeenCalled()
  // Collapsing only hides the body. It must not dispose the controller while
  // the launch RPC is still pending, which would make late-launch cleanup
  // close the newly created native CLI even though the user just folded it.
  const collapse = [...host.querySelectorAll('button')].find(button => button.textContent === '收起终端') as HTMLButtonElement
  await act(async () => { collapse.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(30) })
  expect(host.querySelector('[data-native-cli-output]')).toBeNull()
  expect(host.querySelector('input[aria-label="发送到原生 CLI"]')).toBeNull()
  expect(service.close).not.toHaveBeenCalled()
  expect(service.stream).not.toHaveBeenCalled()
  expect(host.querySelector('[data-native-cli-inventory]')).toBeNull()
  launchAccepted = true
  await act(async () => {
    resolveLaunch({ ok: true, value: { sessionId: 'session-real-lease', terminal: { ...row } } })
    await tick(40)
  })
  await vi.waitFor(() => expect(service.stream).toHaveBeenCalledTimes(1), { timeout: 2500 })
  expect(service.close).not.toHaveBeenCalled()
  const reopen = [...host.querySelectorAll('button')].find(button => button.textContent === '原生 CLI 终端') as HTMLButtonElement
  await act(async () => { reopen.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(30) })
  await vi.waitFor(() => expect(host.querySelector('[data-native-cli-output]')).not.toBeNull(), { timeout: 2500 })
  await act(async () => {
    push({ type: 'ready', id: row.id, snapshotBytes: 0 })
    push({ type: 'chunk', id: row.id, b64: Buffer.from('\x1b[2J\x1b[HAfter-Strict-replay').toString('base64') })
    await tick(30)
  })
  const rows = () => [...host!.querySelectorAll('[data-native-cli-output] .xterm-rows>div')].map(el => el.textContent ?? '').join('\n')
  await vi.waitFor(() => expect(rows()).toContain('After-Strict-replay'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-panel] [role=status]')?.textContent).toBe('原生终端运行中')
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-current="true"]')?.textContent)
    .toContain('Claude · PID 4100 · 运行中 · 100 × 28 · 当前会话'), { timeout: 2500 })
  expect(host.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2)
  expect(service.stream).toHaveBeenCalledTimes(1)
  expect(service.close).not.toHaveBeenCalled()
  // Force the explicit input path to fail, then fold the same tab. Pause is
  // controller state, so it must survive hiding the body and reappear with
  // the same lease and stream rather than being reset by a new controller.
  const rawToggle = [...host.querySelectorAll('button')].find(button => button.textContent === '按键直传：关') as HTMLButtonElement
  await act(async () => { rawToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(20) })
  const input = host.querySelector('input[aria-label="发送到原生 CLI"]') as HTMLInputElement
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true, cancelable: true }))
    await tick(50)
  })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-input-paused]')).not.toBeNull(), { timeout: 2500 })
  expect(service.input).toHaveBeenCalledTimes(1)
  const collapsePaused = [...host.querySelectorAll('button')].find(button => button.textContent === '收起终端') as HTMLButtonElement
  await act(async () => { collapsePaused.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(20) })
  expect(host.querySelector('[data-native-cli-input-paused]')).toBeNull()
  const reopenPaused = [...host.querySelectorAll('button')].find(button => button.textContent === '原生 CLI 终端') as HTMLButtonElement
  await act(async () => { reopenPaused.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick(20) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-input-paused]')).not.toBeNull(), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-input-paused]')?.textContent).toContain('输入已暂停')
  expect(host.querySelector('input[aria-label="发送到原生 CLI"]')?.hasAttribute('readonly')).toBe(true)
  expect(service.input).toHaveBeenCalledTimes(1)
  expect(service.stream).toHaveBeenCalledTimes(1)
  expect(service.close).not.toHaveBeenCalled()
  // The lease belongs to session A. A prop switch to B must not expose its
  // paused screen or subscription while B acquires its own controller.
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(TabComponent!, { nativeSessionId: 'session-b' })))
    await tick(40)
  })
  await vi.waitFor(() => expect(iterator.return).toHaveBeenCalled(), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-input-paused]')).toBeNull()
  expect(host.querySelector('[data-native-cli-output] .xterm')).toBeNull()
  expect(host.querySelector('[data-native-cli-output]')?.textContent).toContain('尚无终端输出')
  expect(host.querySelector('[data-native-cli-size]')).toBeNull()
  expect(host.querySelector('[data-native-cli-panel] [role=status]')?.textContent).toBe('未启动')
  expect(service.close).not.toHaveBeenCalled()
  await act(async () => root.unmount())
})

it('shows a read-only shared inventory with denied and successful refresh isolated from terminal controls', async () => {
  const snapshot = { phase: 'idle', text: '', renderEpoch: 1, outputRevision: 0, cols: 100, rows: 28,
    error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
  const view = { getSnapshot: () => snapshot, subscribe: () => () => {}, launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), dispose: vi.fn() }
  const other = { id: 'terminal-other', terminalId: 'terminal-other', sessionId: 'session-other', preset: 'codex',
    cwd: 'C:\\other', pid: 4200, cols: 80, rows: 24, status: 'exited', exitCode: 7, startedAt: '2026-12-22T00:00:00.000Z' }
  const own = { ...other, id: 'terminal-own', terminalId: 'terminal-own', sessionId: 's', preset: 'claude', cwd: 'C:\\own',
    pid: 4100, cols: 100, rows: 28, status: 'running', exitCode: null }
  const list = vi.fn().mockRejectedValueOnce(new Error('remote access: denied')).mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('access revoked')).mockResolvedValueOnce([own, other])
  const inventory = nativeInventoryState({ list })
  const openRelatedSession = vi.fn((): string | Promise<string> => '')
  const observedViews: any[] = []
  const observeTerminal = vi.fn(row => {
    const text = 'Other terminal live output'
    const observed = { phase: 'running', text, renderEpoch: 1, outputRevision: 1, cols: row.cols, rows: row.rows,
      error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
    const observedView = { getSnapshot: () => observed, subscribe: () => () => {},
      readOutput: (epoch: number, offset: number | null) => epoch !== 1 ? undefined : {
        epoch: 1, reset: offset === null, offset: offset ?? 0, end: text.length,
        text: (offset === null || offset === 0) ? text : '', truncated: false,
      },
      refresh: vi.fn(async () => {}), dispose: vi.fn(),
      launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn() }
    observedViews.push(observedView)
    return observedView
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null,
      React.createElement(NativeCliDock, { sessionId: 's', parentView: view, initialOpen: true, inventory, openRelatedSession, observeTerminal })))
    await tick(30)
  })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-error]')?.textContent)
    .toContain('终端清单暂不可用：remote access: denied'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory]')?.getAttribute('aria-label')).toBe('共享终端清单（只读）')
  expect([...host.querySelectorAll('[data-native-cli-panel] button')].some(button => button.textContent === 'Claude')).toBe(true)
  expect(list.mock.calls.every(call => JSON.stringify(call) === '[{}]')).toBe(true)
  expect(view.launch).not.toHaveBeenCalled()
  const refresh = async () => {
    await act(async () => {
      (host!.querySelector('[data-native-cli-inventory-refresh]') as HTMLButtonElement).click()
      await tick(30)
    })
  }
  await refresh()
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-empty]')?.textContent)
    .toBe('宿主当前没有已归属的原生终端。'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory-error]')).toBeNull()
  await refresh()
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-error]')?.textContent)
    .toContain('本次刷新失败，上次结果为空（不代表当前为空）：access revoked'), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory-empty]')).toBeNull()
  expect(host.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(0)
  await refresh()
  await vi.waitFor(() => expect(host!.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory-current="true"]')?.textContent)
    .toContain('Claude · PID 4100 · 运行中 · 100 × 28 · 当前会话')
  expect(host.querySelector('[data-native-cli-inventory-current="false"]')?.textContent)
    .toContain('Codex · PID 4200 · 已退出（退出码 7） · 80 × 24 · 其他已归属会话')
  expect(host.querySelector('[data-native-cli-inventory-error]')).toBeNull()
  list.mockRejectedValueOnce(new Error('refresh revoked'))
  await refresh()
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-error]')?.textContent)
    .toContain('本次刷新失败，以下为上次结果：refresh revoked'), { timeout: 2500 })
  expect(host.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2)
  expect(host.querySelector('[data-native-cli-inventory-empty]')).toBeNull()
  const inventoryRoot = host.querySelector('[data-native-cli-inventory]')!
  expect(inventoryRoot.querySelectorAll('button')).toHaveLength(3)
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-current="true"] button')).toBeNull()
  const observeButton = inventoryRoot.querySelector('[data-native-cli-inventory-observe="terminal-other"]') as HTMLButtonElement
  expect(observeButton.getAttribute('aria-label')).toBe('只读观察：Codex · PID 4200')
  expect(observeButton.getAttribute('aria-pressed')).toBe('false')
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-observation]')).toBeNull()
  const callsBeforeObserve = list.mock.calls.length
  await act(async () => { observeButton.click(); await tick(60) })
  expect(observeTerminal).toHaveBeenCalledWith(other)
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-observation="terminal-other"]')).not.toBeNull(), { timeout: 2500 })
  const observedView = observedViews.at(-1)
  expect(observedView.refresh).toHaveBeenCalled()
  expect(observeButton.getAttribute('aria-pressed')).toBe('true')
  expect(observeButton.textContent).toBe('停止只读观察')
  expect(list).toHaveBeenCalledTimes(callsBeforeObserve)
  await vi.waitFor(() => expect([...host!.querySelector('[data-native-cli-inventory-observation="terminal-other"]')!
    .querySelectorAll('.xterm-rows > div')].map(row => row.textContent ?? '').join('\n')).toContain('Other terminal live output'), { timeout: 2500 })
  for (const action of [observedView.launch, observedView.input, observedView.resize, observedView.close]) expect(action).not.toHaveBeenCalled()
  await act(async () => { observeButton.click(); await tick(40) })
  expect(host.querySelector('[data-native-cli-inventory-observation]')).toBeNull()
  expect(observedViews.every(item => item.dispose.mock.calls.length === 1)).toBe(true)
  for (const item of observedViews) for (const action of [item.launch, item.input, item.resize, item.close]) expect(action).not.toHaveBeenCalled()
  const navigate = inventoryRoot.querySelector('[data-native-cli-inventory-open="terminal-other"]') as HTMLButtonElement
  expect(navigate.getAttribute('aria-label')).toBe('转到所属会话：Codex · PID 4200')
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-hint]')?.textContent)
    .toContain('会显示那里的原生终端，不控制终端')
  const callsBeforeNavigation = list.mock.calls.length
  await act(async () => { navigate.click(); await tick(20) })
  expect(openRelatedSession.mock.calls).toEqual([['session-other']])
  expect(list).toHaveBeenCalledTimes(callsBeforeNavigation)
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-error]')).toBeNull()
  openRelatedSession.mockReturnValueOnce('无法打开所属会话，请先从 DSH 会话列表选择')
  await act(async () => { navigate.click(); await tick(20) })
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-error]')?.textContent)
    .toBe('无法打开所属会话，请先从 DSH 会话列表选择')
  await act(async () => { navigate.click(); await tick(20) })
  expect(openRelatedSession.mock.calls).toHaveLength(3)
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-error]')).toBeNull()
  openRelatedSession.mockReturnValueOnce(Promise.resolve('异步导航失败'))
  await act(async () => { navigate.click(); await tick(20) })
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-error]')?.textContent)
    .toBe('异步导航失败')
  openRelatedSession.mockReturnValueOnce(Promise.resolve(''))
  await act(async () => { navigate.click(); await tick(20) })
  expect(inventoryRoot.querySelector('[data-native-cli-inventory-navigation-error]')).toBeNull()
  // Returning to the window can reveal changes made by other sessions. A
  // hidden document must not start background list polling.
  list.mockResolvedValueOnce([other])
  await act(async () => { window.dispatchEvent(new Event('focus')); await tick(30) })
  await vi.waitFor(() => expect(host!.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(1), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-inventory-current="false"]')?.textContent).toContain('Codex · PID 4200')
  expect(host.querySelector('[data-native-cli-inventory-error]')).toBeNull()
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  const hiddenCalls = list.mock.calls.length
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await tick(30) })
    expect(list).toHaveBeenCalledTimes(hiddenCalls)
  } finally { Reflect.deleteProperty(document, 'visibilityState') }
  list.mockResolvedValueOnce([own])
  await act(async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    await tick(30)
    Reflect.deleteProperty(document, 'visibilityState')
  })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-current="true"]')?.textContent)
    .toContain('Claude · PID 4100'), { timeout: 2500 })
  expect(host.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(1)
  expect(list.mock.calls.every(call => JSON.stringify(call) === '[{}]')).toBe(true)
  for (const action of [view.launch, view.input, view.resize, view.close, view.dispose]) expect(action).not.toHaveBeenCalled()
  await act(async () => root.unmount())
  inventory.dispose()
})

it('requires explicit takeover before sending text to another terminal, and releasing control leaves it running', async () => {
  const own = { id: 'terminal-own', terminalId: 'terminal-own', sessionId: 's', preset: 'claude',
    cwd: 'C:\\own', pid: 4100, cols: 100, rows: 28, status: 'running', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z' }
  const other = { id: 'terminal-other', terminalId: 'terminal-other', sessionId: 'session-other', preset: 'codex',
    cwd: 'C:\\other', pid: 4200, cols: 80, rows: 24, status: 'running', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z' }
  const list = vi.fn(async () => [own, other])
  const inventory = nativeInventoryState({ list })
  const primary = makeView()
  const observedViews: any[] = []
  const observeTerminal = vi.fn(row => {
    const text = 'Other terminal observed output'
    const snapshot = { phase: 'running', text, renderEpoch: 1, outputRevision: 1, cols: row.cols, rows: row.rows,
      error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
    const observed = { getSnapshot: () => snapshot, subscribe: () => () => {},
      readOutput: (_epoch: number, offset: number | null) => ({ epoch: 1, reset: offset === null,
        offset: offset ?? 0, end: text.length, text: (offset === null || offset === 0) ? text : '', truncated: false }),
      refresh: vi.fn(async () => {}), dispose: vi.fn(), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn() }
    observedViews.push(observed)
    return observed
  })
  const sent: string[] = []
  let failNext = false
  const controlViews: any[] = []
  const controlTerminal = vi.fn(row => {
    let state: any = { phase: 'running', text: 'Controlled terminal output', renderEpoch: 1, outputRevision: 1,
      cols: row.cols, rows: row.rows, error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
    const listeners = new Set<() => void>()
    const publish = (patch: any) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
    const text = state.text
    const input = vi.fn(async (value: string) => {
      await tick(5)
      sent.push(value)
      if (failNext) { failNext = false; publish({ inputPaused: true, inputError: 'write not confirmed' }) }
    })
    const control: any = { getSnapshot: () => state,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      readOutput: (_epoch: number, offset: number | null) => ({ epoch: 1, reset: offset === null,
        offset: offset ?? 0, end: text.length, text: (offset === null || offset === 0) ? text : '', truncated: false }),
      refresh: vi.fn(async () => {}), input,
      resumeInput: vi.fn(async () => { publish({ inputPaused: false, inputError: null }); return true }),
      dispose: vi.fn() }
    controlViews.push(control)
    return control
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null, React.createElement(NativeCliDock, {
      sessionId: 's', parentView: primary.view, initialOpen: true, inventory, observeTerminal, controlTerminal })))
    await tick(50)
  })
  await vi.waitFor(() => expect(host!.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2), { timeout: 2500 })
  const observe = host.querySelector('[data-native-cli-inventory-observe="terminal-other"]') as HTMLButtonElement
  await act(async () => { observe.click(); await tick(70) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-take-control="terminal-other"]')).not.toBeNull(), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-control-input]')).toBeNull()
  const take = host.querySelector('[data-native-cli-inventory-take-control="terminal-other"]') as HTMLButtonElement
  expect(take.getAttribute('aria-label')).toBe('接管输入：Codex · PID 4200')
  expect(host.querySelector('[data-native-cli-inventory-control-hint]')?.textContent)
    .toContain('退出接管只释放本视图，不关闭原终端')
  expect(observeTerminal.mock.calls.at(-1)![0]).toEqual(other)
  expect(controlTerminal).not.toHaveBeenCalled()
  expect(sent).toEqual([])
  for (const action of [primary.view.input, primary.view.launch, primary.view.resize, primary.view.close]) expect(action).not.toHaveBeenCalled()
  const readOnlyLease = observedViews.at(-1)
  for (const action of [readOnlyLease.input, readOnlyLease.launch, readOnlyLease.resize, readOnlyLease.close]) expect(action).not.toHaveBeenCalled()

  await act(async () => { take.click(); await tick(70) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-control-observation="terminal-other"]')).not.toBeNull(), { timeout: 2500 })
  expect(controlTerminal).toHaveBeenCalledWith(other)
  const controller = controlViews.at(-1)
  expect(observedViews.every(item => item.dispose.mock.calls.length === 1)).toBe(true)
  expect(host.querySelector('[data-native-cli-inventory-observation]')?.getAttribute('aria-label'))
    .toBe('正在接管输入：Codex · PID 4200')
  expect(host.querySelector('[data-native-cli-control-warning]')?.textContent)
    .toContain('原会话仍保留自己的输入入口，请勿同时键入')
  expect((host.querySelector('[data-native-cli-control-text]') as HTMLInputElement).placeholder)
    .toBe('输入文本；回车发送')
  for (const absent of ['launch', 'resize', 'close']) expect(controller[absent]).toBeUndefined()
  const input = host.querySelector('[data-native-cli-control-text]') as HTMLInputElement
  const setDraft = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await tick(10)
    })
  }
  await setDraft('typed to other')
  await act(async () => { (host!.querySelector('[data-native-cli-control-send-text]') as HTMLButtonElement).click(); await tick(25) })
  expect(sent).toEqual(['typed to other'])
  await setDraft('line command')
  await act(async () => { (host!.querySelector('[data-native-cli-control-send-enter]') as HTMLButtonElement).click(); await tick(25) })
  expect(sent).toEqual(['typed to other', 'line command\r'])
  failNext = true
  await setDraft('write that is denied')
  await act(async () => { (host!.querySelector('[data-native-cli-control-send-enter]') as HTMLButtonElement).click(); await tick(30) })
  expect(sent).toEqual(['typed to other', 'line command\r', 'write that is denied\r'])
  expect(host.querySelector('[data-native-cli-control-paused]')).not.toBeNull()
  expect((host.querySelector('[data-native-cli-control-text]') as HTMLInputElement).disabled).toBe(true)
  expect(input.value).toBe('write that is denied')
  await act(async () => { (host!.querySelector('[data-native-cli-control-resume]') as HTMLButtonElement).click(); await tick(30) })
  expect(controller.resumeInput).toHaveBeenCalledTimes(1)
  expect(host.querySelector('[data-native-cli-control-paused]')).toBeNull()
  await setDraft('resumed input')
  await act(async () => { (host!.querySelector('[data-native-cli-control-send-text]') as HTMLButtonElement).click(); await tick(25) })
  expect(sent.at(-1)).toBe('resumed input')
  expect(input.value).toBe('')
  expect(primary.view.input).not.toHaveBeenCalled()
  for (const action of [primary.view.launch, primary.view.resize, primary.view.close]) expect(action).not.toHaveBeenCalled()
  expect(controller.launch).toBeUndefined()
  expect(controller.resize).toBeUndefined()
  expect(controller.close).toBeUndefined()

  await act(async () => { (host!.querySelector('[data-native-cli-control-exit]') as HTMLButtonElement).click(); await tick(60) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-control-input]')).toBeNull(), { timeout: 2500 })
  expect(host.querySelector('[data-native-cli-control-observation]')).toBeNull()
  expect(host.querySelector('[data-native-cli-inventory-observation]')?.getAttribute('aria-label')).toBe('只读观察：Codex · PID 4200')
  expect(controller.dispose).toHaveBeenCalledTimes(1)
  expect(controlViews.every(item => item.dispose.mock.calls.length === 1)).toBe(true)
  expect(sent.at(-1)).toBe('resumed input')
  expect(host.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2)
  expect(observeTerminal.mock.calls.at(-1)![0]).toEqual(other)
  await act(async () => { root.unmount() })
  inventory.dispose()
  expect(observedViews.every(item => item.dispose.mock.calls.length === 1)).toBe(true)
  for (const item of observedViews) for (const action of [item.input, item.launch, item.resize, item.close]) expect(action).not.toHaveBeenCalled()
  for (const action of [primary.view.input, primary.view.launch, primary.view.resize, primary.view.close]) expect(action).not.toHaveBeenCalled()
})

it('offers a way back to read-only observation when opening takeover throws', async () => {
  const own = { id: 'terminal-own', terminalId: 'terminal-own', sessionId: 's', preset: 'claude',
    cwd: 'C:\\own', pid: 4100, cols: 100, rows: 28, status: 'running', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z' }
  const other = { id: 'terminal-other', terminalId: 'terminal-other', sessionId: 'session-other', preset: 'codex',
    cwd: 'C:\\other', pid: 4200, cols: 80, rows: 24, status: 'running', exitCode: null, startedAt: '2026-12-22T00:00:00.000Z' }
  const inventory = nativeInventoryState({ list: vi.fn(async () => [own, other]) })
  const primary = makeView()
  const observedViews: any[] = []
  const observeTerminal = vi.fn(row => {
    const text = 'Other terminal observed output'
    const snapshot = { phase: 'running', text, renderEpoch: 1, outputRevision: 1, cols: row.cols, rows: row.rows,
      error: null, inputPaused: false, inputError: null, resizeError: null, exitCode: null }
    const observed = { getSnapshot: () => snapshot, subscribe: () => () => {},
      readOutput: (_epoch: number, offset: number | null) => ({ epoch: 1, reset: offset === null,
        offset: offset ?? 0, end: text.length, text: (offset === null || offset === 0) ? text : '', truncated: false }),
      refresh: vi.fn(async () => {}), dispose: vi.fn(), launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn() }
    observedViews.push(observed)
    return observed
  })
  const controlTerminal = vi.fn(() => { throw new Error('takeover lease unavailable') })
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  await act(async () => {
    root.render(React.createElement(NativeCliDock, {
      sessionId: 's', parentView: primary.view, initialOpen: true, inventory, observeTerminal, controlTerminal,
    }))
    await tick(50)
  })
  await vi.waitFor(() => expect(host!.querySelectorAll('[data-native-cli-inventory-row]')).toHaveLength(2), { timeout: 2500 })
  const observe = host.querySelector('[data-native-cli-inventory-observe="terminal-other"]') as HTMLButtonElement
  await act(async () => { observe.click(); await tick(70) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-take-control="terminal-other"]')).not.toBeNull(), { timeout: 2500 })
  const take = host.querySelector('[data-native-cli-inventory-take-control="terminal-other"]') as HTMLButtonElement
  await act(async () => { take.click(); await tick(70) })
  expect(controlTerminal).toHaveBeenCalledWith(other)
  const observation = host.querySelector('[data-native-cli-inventory-observation="terminal-other"]')!
  expect(observation.querySelector('[role="status"]')?.textContent).toBe('接管输入无法打开')
  expect(host.querySelector('[data-native-cli-control-input]')).toBeNull()
  const exit = observation.querySelector('[data-native-cli-control-exit]') as HTMLButtonElement
  expect(exit?.textContent).toBe('退出接管，返回只读观察')
  await act(async () => { exit.click(); await tick(70) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-inventory-take-control="terminal-other"]')).not.toBeNull(), { timeout: 2500 })
  expect(observeTerminal.mock.calls.length).toBeGreaterThanOrEqual(2)
  expect(controlTerminal).toHaveBeenCalledTimes(1)
  expect(host.querySelector('[data-native-cli-control-exit]')).toBeNull()
  expect(host.querySelector('[data-native-cli-inventory-observation="terminal-other"]')?.getAttribute('aria-label'))
    .toBe('只读观察：Codex · PID 4200')
  expect(observedViews).toHaveLength(2)
  expect(observedViews[0].dispose).toHaveBeenCalledTimes(1)
  expect(observedViews[1].dispose).not.toHaveBeenCalled()
  for (const action of [primary.view.input, primary.view.launch, primary.view.resize, primary.view.close]) expect(action).not.toHaveBeenCalled()
  await act(async () => { root.unmount() })
  inventory.dispose()
  expect(observedViews.every(item => item.dispose.mock.calls.length === 1)).toBe(true)
})

it('copies the selected terminal text without sending the clipboard chord to the PTY', async () => {
  const writeText = vi.fn(async (_text: string) => {})
  const readText = vi.fn(async () => '')
  installClipboard({ writeText, readText })
  const getSelection = vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue('first line\n第二行')
  const { view, publish, root } = await mountScreen({ nativeSurface: true })
  await publish({ append: '\x1b[2J\x1b[Hcopy me' })
  const helper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  const key = (init: KeyboardEventInit & { keyCode?: number }) => helper.dispatchEvent(new KeyboardEvent('keydown', {
    bubbles: true, cancelable: true, code: 'KeyC', keyCode: 67, ...init,
  }))

  expect(key({ key: 'C', ctrlKey: true, shiftKey: true })).toBe(false)
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('first line\n第二行'))
  expect(getSelection).toHaveBeenCalled()
  expect(view.input).not.toHaveBeenCalled()
  expect(readText).not.toHaveBeenCalled()

  getSelection.mockReturnValue('')
  await act(async () => {
    expect(key({ key: 'C', ctrlKey: true, shiftKey: true })).toBe(false)
    await tick(20)
  })
  expect(writeText).toHaveBeenCalledTimes(1)
  expect(view.input).not.toHaveBeenCalled()

  await act(async () => {
    key({ key: 'c', ctrlKey: true, code: 'KeyC', keyCode: 67 })
    await tick(20)
  })
  await vi.waitFor(() => expect(view.input).toHaveBeenLastCalledWith('\x03'))
  expect(writeText).toHaveBeenCalledTimes(1)
  await act(async () => root.unmount())
})

it('pastes clipboard text through xterm input and drops a pending paste after input pauses or unmounts', async () => {
  const readText = vi.fn(async () => 'pasted 中文\r\nsecond line')
  installClipboard({ readText, writeText: vi.fn(async () => {}) })
  const { view, publish, root } = await mountScreen({ nativeSurface: true })
  await publish({ append: '\x1b[2J\x1b[Hprompt' })
  const helper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  const paste = () => helper.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'V', code: 'KeyV', keyCode: 86, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
  }))

  expect(paste()).toBe(false)
  await vi.waitFor(() => expect(view.input).toHaveBeenCalledWith('pasted 中文\rsecond line'))
  expect(readText).toHaveBeenCalledTimes(1)

  view.input.mockClear()
  readText.mockReset()
  let resolveRead!: (text: string) => void
  readText.mockReturnValue(new Promise<string>(resolve => { resolveRead = resolve }))
  await act(async () => {
    expect(paste()).toBe(false)
    await tick(10)
  })
  expect(readText).toHaveBeenCalledTimes(1)
  await publish({ inputPaused: true })
  await act(async () => { resolveRead('must not reach the paused terminal'); await tick(20) })
  expect(view.input).not.toHaveBeenCalled()

  // A separate screen whose session leaves while the clipboard is pending.
  await act(async () => root.unmount())
  const second = await mountScreen({ nativeSurface: true })
  const secondHelper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  readText.mockReset()
  let resolveSecond!: (text: string) => void
  readText.mockReturnValue(new Promise<string>(resolve => { resolveSecond = resolve }))
  await act(async () => {
    expect(secondHelper.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'V', code: 'KeyV', keyCode: 86, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    }))).toBe(false)
    await tick(10)
  })
  await act(async () => { second.root.unmount(); await tick(10) })
  await act(async () => { resolveSecond('must not reach an unmounted terminal'); await tick(20) })
  expect(second.view.input).not.toHaveBeenCalled()
  expect(second.view.input).not.toHaveBeenCalledWith('must not reach an unmounted terminal')
})

it('shows generic clipboard errors without leaking selected or pasted text and never sends failed input', async () => {
  const secret = 'private clipboard content 不应出现在提示里'
  const writeText = vi.fn(async () => { throw new Error(`denied ${secret}`) })
  const readText = vi.fn(async () => { throw new Error(`denied ${secret}`) })
  installClipboard({ writeText, readText })
  vi.spyOn(Terminal.prototype, 'getSelection').mockReturnValue(secret)
  const { view, publish, root } = await mountScreen({ nativeSurface: true })
  await publish({ append: '\x1b[2J\x1b[Hprompt' })
  const helper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  const key = (key: string, ctrlKey = true, shiftKey = true) => helper.dispatchEvent(new KeyboardEvent('keydown', {
    key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey, shiftKey, bubbles: true, cancelable: true,
  }))

  await act(async () => {
    expect(key('C')).toBe(false)
    await tick(20)
  })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-clipboard-notice]')?.textContent)
    .toContain('无法复制终端选区'))
  expect(host!.querySelector('[data-native-cli-clipboard-notice]')?.getAttribute('role')).toBe('alert')
  let notice = host!.querySelector('[data-native-cli-clipboard-notice]')!.textContent!
  expect(notice).not.toContain(secret)
  expect(notice).not.toContain('denied')
  expect(view.input).not.toHaveBeenCalled()

  await act(async () => {
    expect(key('V')).toBe(false)
    await tick(20)
  })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-clipboard-notice]')?.textContent)
    .toContain('无法粘贴到终端'))
  notice = host!.querySelector('[data-native-cli-clipboard-notice]')!.textContent!
  expect(notice).not.toContain(secret)
  expect(notice).not.toContain('denied')
  expect(view.input).not.toHaveBeenCalled()
  expect(host!.querySelector('[data-native-cli-render-notice]')).toBeNull()

  installClipboard({})
  await act(async () => { expect(key('V')).toBe(false); await tick(20) })
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-clipboard-notice]')?.textContent)
    .toContain('没有可用的剪贴板读取权限'))
  expect(view.input).not.toHaveBeenCalled()
  await act(async () => root.unmount())
})

it('opens local terminal search without PTY input and returns focus and typing to the terminal on Escape', async () => {
  const writeText = vi.fn(async (_text: string) => {})
  installClipboard({ writeText, readText: vi.fn(async () => '') })
  const { view, publish, root } = await mountScreen({ nativeSurface: true })
  await publish({ append: '\x1b[2J\x1b[Halpha needle omega\r\nbeta needle delta' })
  await vi.waitFor(() => expect(host!.querySelector('.xterm-rows')?.textContent).toContain('needle'), { timeout: 2500 })
  const helper = host!.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement
  expect(host!.querySelector('[data-native-cli-find]')).toBeNull()
  const open = new KeyboardEvent('keydown', {
    key: 'F', code: 'KeyF', keyCode: 70, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
  })
  await act(async () => { helper.dispatchEvent(open); await tick(20) })
  expect(open.defaultPrevented).toBe(true)
  await vi.waitFor(() => expect(host!.querySelector('[data-native-cli-find]')).not.toBeNull())
  const input = host!.querySelector('[data-native-cli-find-input]') as HTMLInputElement
  expect(document.activeElement).toBe(input)
  expect(view.input).not.toHaveBeenCalled()

  const type = (value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  await act(async () => { type('missing'); await tick(20) })
  expect(host!.querySelector('[data-native-cli-find-status]')?.textContent).toBe('未找到')
  await act(async () => { type('needle'); await tick(20) })
  expect(host!.querySelector('[data-native-cli-find-status]')?.textContent).not.toBe('未找到')
  expect(view.input).not.toHaveBeenCalled()

  const escape = new KeyboardEvent('keydown', {
    key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true,
  })
  await act(async () => { input.dispatchEvent(escape); await tick(20) })
  expect(escape.defaultPrevented).toBe(true)
  expect(host!.querySelector('[data-native-cli-find]')).toBeNull()
  expect(document.activeElement).toBe(helper)
  expect(view.input).not.toHaveBeenCalled()

  const copy = new KeyboardEvent('keydown', {
    key: 'C', code: 'KeyC', keyCode: 67, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
  })
  await act(async () => { helper.dispatchEvent(copy); await tick(20) })
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('needle'))
  await act(async () => {
    helper.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
    helper.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
    await tick(20)
  })
  await vi.waitFor(() => expect(view.input).toHaveBeenLastCalledWith('\r'))
  await act(async () => root.unmount())
})
