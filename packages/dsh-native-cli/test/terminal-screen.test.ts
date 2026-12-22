// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, expect, it, vi } from 'vitest'
import { NativeCliDock } from '../src/panel.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
let host: HTMLDivElement | undefined
afterEach(async () => {
  if (host) await act(async () => { host?.remove() })
  host = undefined
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function makeView() {
  let log = ''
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
        return { epoch: state.renderEpoch, reset: true, offset: 0, end: log.length, text: log, truncated: false }
      }
      const from = offset === null ? 0 : Math.min(offset, log.length)
      return { epoch: state.renderEpoch, reset: offset === null || offset !== from, offset: from, end: log.length, text: log.slice(from), truncated: false }
    },
    launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), dispose: vi.fn(),
  }
  const publish = async (patch: { append?: string; renderEpoch?: number; cols?: number; rows?: number }) => {
    const { append = '', ...rest } = patch
    if (rest.renderEpoch !== undefined && rest.renderEpoch !== state.renderEpoch) log = ''
    if (append) log += append
    state = {
      ...state, ...rest, text: (state.text + append).slice(-262144),
      outputRevision: state.outputRevision + (append ? 1 : 0),
    }
    await act(async () => { for (const listener of listeners) listener(); await tick(20) })
  }
  return { view, publish, state: () => state }
}

async function mountScreen() {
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
        React.createElement(NativeCliDock, { sessionId, parentView: view, initialOpen: true })))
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
