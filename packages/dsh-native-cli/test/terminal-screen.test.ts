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

async function mountScreen() {
  let state: any = {
    phase: 'running', text: '', renderEpoch: 1, outputRevision: 0, cols: 100, rows: 28,
    error: null, inputPaused: false, inputError: null, resizeError: null, snapshotBytes: 0, exitCode: null,
  }
  const listeners = new Set<() => void>()
  const view = {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSnapshot: () => state, launch: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), dispose: vi.fn(),
  }
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: vi.fn(() => ({
    matches: false, media: '', onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false },
  })) })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ measureText: (value: string) => ({ width: value.length * 7 }) } as any)
  await act(async () => {
    root.render(React.createElement(React.StrictMode, null,
      React.createElement(NativeCliDock, { sessionId: 's', parentView: view, initialOpen: true })))
  })
  const publish = async (patch: Record<string, unknown>) => {
    const revision = typeof patch.outputRevision === 'number' ? patch.outputRevision : state.outputRevision
    state = { ...state, ...patch, outputRevision: revision }
    await act(async () => { for (const listener of listeners) listener(); await tick(20) })
  }
  return { view, publish, root }
}

it('replays the snapshot across StrictMode and renders later revisions without emulator-driven input', async () => {
  const { view, publish, root } = await mountScreen()
  const output = () => host!.querySelector('[data-native-cli-output]')!
  const rows = () => [...output().querySelectorAll('.xterm-rows>div')].map(row => row.textContent ?? '').join('\n')
  await publish({ text: '\x1b[2J\x1b[H\x1b[32mHello\x1b[0m', outputRevision: 1 })
  await vi.waitFor(() => expect(rows()).toContain('Hello'), { timeout: 2500 })
  expect(output().querySelectorAll('.xterm-rows>div').length).toBe(28)
  expect(rows()).not.toContain('\x1b')
  expect(view.input).not.toHaveBeenCalled()

  await publish({ text: '\x1b[2J\x1b[H\x1b[32mHello\x1b[0m\r\nlater', outputRevision: 2 })
  await vi.waitFor(() => expect(rows()).toContain('later'), { timeout: 2500 })
  expect(view.input).not.toHaveBeenCalled()

  await publish({ cols: 79, rows: 23 })
  await vi.waitFor(() => expect(output().querySelectorAll('.xterm-rows>div').length).toBe(23), { timeout: 2500 })
  expect(view.resize).not.toHaveBeenCalled()
  await publish({ text: 'rewritten', outputRevision: 3, renderEpoch: 2 })
  await vi.waitFor(() => expect(rows()).toContain('rewritten'), { timeout: 2500 })
  expect(rows()).not.toContain('later')
  await act(async () => root.unmount())
  expect(host.querySelector('.xterm')).toBeNull()
})
