// @vitest-environment jsdom
import React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  NativeSessionCliOption, createNativeCliForSession,
} from '../src/new-session-cli.js'

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))
let host: HTMLDivElement | undefined
afterEach(async () => {
  if (host) await act(async () => { host?.remove() })
  host = undefined
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const session = (blank: boolean) => (selector: (snapshot: any) => unknown) => selector({
  ids: ['s-new'], byId: { 's-new': { id: 's-new', blank } },
})
const blankSessions = (...ids: string[]) => (selector: (snapshot: any) => unknown) => selector({
  ids, byId: Object.fromEntries(ids.map(id => [id, { id, blank: true }])),
})

function inventory(rows: Array<Record<string, unknown>> = []) {
  const snapshot = { rows, loaded: true, loading: false, error: null, revision: 1 }
  return { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn(async () => true) }
}

async function renderOption(overrides: Record<string, unknown> = {}) {
  host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const props = {
    sessionId: 's-new', useSessions: session(true), inventory: inventory(),
    launchNative: vi.fn(), openNative: vi.fn(), ...overrides,
  }
  await act(async () => {
    root.render(React.createElement(NativeSessionCliOption, props))
    await tick(25)
  })
  return { root, props, select: () => host!.querySelector('select[aria-label="是否为此新会话创建原生 CLI"]') as HTMLSelectElement }
}

const choose = (select: HTMLSelectElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value)
  select.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('native CLI option on a new session', () => {
  it('shows an explicit no-create default and the three CLI choices without launching', async () => {
    const { root, props, select } = await renderOption()
    expect([...select().options].map(option => option.textContent)).toEqual(['不创建', 'Claude', 'Codex', 'Agy'])
    expect(select().value).toBe('')
    expect(host!.querySelector('[data-native-cli-new-session="chooser"]')).not.toBeNull()
    expect(document.getElementById('dsh-native-cli-new-session-style')).not.toBeNull()
    expect(props.inventory.refresh).toHaveBeenCalledTimes(1)
    expect(props.launchNative).not.toHaveBeenCalled()
    expect(props.openNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('creates only the chosen CLI for this session after the user changes the selector', async () => {
    let finish!: (result: { ok: boolean }) => void
    const launchNative = vi.fn(() => new Promise(resolve => { finish = resolve }))
    const { root, select } = await renderOption({ launchNative })
    expect(launchNative).not.toHaveBeenCalled()
    await act(async () => {
      choose(select(), 'claude')
      await tick(20)
    })
    expect(launchNative).toHaveBeenCalledTimes(1)
    expect(launchNative).toHaveBeenCalledWith('s-new', 'claude')
    expect(select().value).toBe('claude')
    expect(select().disabled).toBe(true)
    expect(select().getAttribute('aria-busy')).toBe('true')
    await act(async () => {
      finish({ ok: true })
      await tick(20)
    })
    expect(select().disabled).toBe(false)
    expect(host!.querySelector('[role="alert"]')).toBeNull()
    await act(async () => root.unmount())
  })

  it('reports a failed creation once, clears the failed choice and never retries on its own', async () => {
    const launchNative = vi.fn(async () => ({ ok: false, error: 'CLI 启动失败：测试' }))
    const { root, select } = await renderOption({ launchNative })
    await act(async () => {
      choose(select(), 'codex')
      await tick(30)
    })
    expect(launchNative).toHaveBeenCalledTimes(1)
    expect(launchNative).toHaveBeenCalledWith('s-new', 'codex')
    expect(select().value).toBe('')
    expect(select().disabled).toBe(false)
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('CLI 启动失败：测试')
    await act(async () => { await tick(50) })
    expect(launchNative).toHaveBeenCalledTimes(1)
    await act(async () => root.unmount())
  })

  it('shows a rejected launch request as an error without retrying', async () => {
    const launchNative = vi.fn(async () => { throw new Error('RPC unavailable') })
    const { root, select } = await renderOption({ launchNative })
    await act(async () => {
      choose(select(), 'claude')
      await tick(30)
    })
    expect(launchNative).toHaveBeenCalledTimes(1)
    expect(select().value).toBe('')
    expect(select().disabled).toBe(false)
    expect(host!.querySelector('[role="alert"]')?.textContent).toBe('RPC unavailable')
    await act(async () => { await tick(40) })
    expect(launchNative).toHaveBeenCalledTimes(1)
    await act(async () => root.unmount())
  })

  it('resets the option and ignores a late reply when the session changes', async () => {
    let finish!: (result: { ok: boolean; error?: string }) => void
    const launchNative = vi.fn(() => new Promise<{ ok: boolean; error?: string }>(resolve => { finish = resolve }))
    const { root, props, select } = await renderOption({ launchNative })
    await act(async () => {
      choose(select(), 'claude')
      await tick(20)
    })
    expect(select().value).toBe('claude')
    expect(select().disabled).toBe(true)
    await act(async () => {
      root.render(React.createElement(NativeSessionCliOption, {
        ...props, sessionId: 's-other', useSessions: blankSessions('s-other'),
      }))
      await tick(25)
    })
    expect(select().value).toBe('')
    expect(select().disabled).toBe(false)
    expect(launchNative).toHaveBeenCalledWith('s-new', 'claude')
    await act(async () => { finish({ ok: false, error: 'stale failure' }); await tick(20) })
    expect(select().value).toBe('')
    expect(select().disabled).toBe(false)
    expect(host!.querySelector('[role="alert"]')).toBeNull()
    await act(async () => root.unmount())
  })

  it('ignores a late resolved reply after the option unmounts', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let finish!: (result: { ok: boolean }) => void
    const launchNative = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve }))
    const { root, props, select } = await renderOption({ launchNative })
    await act(async () => { choose(select(), 'codex'); await tick(20) })
    await act(async () => { await root.unmount(); await tick(10) })
    await act(async () => { finish({ ok: false }); await tick(20) })
    expect(launchNative).toHaveBeenCalledWith('s-new', 'codex')
    expect(props.openNative).not.toHaveBeenCalled()
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('reuses this session’s existing CLI by opening the workspace, never launching a duplicate', async () => {
    const inv = inventory([{ sessionId: 's-new', preset: 'claude', status: 'running' }])
    const { root, props } = await renderOption({ inventory: inv })
    expect(host!.querySelector('select')).toBeNull()
    const open = host!.querySelector('[data-native-cli-new-session="existing"] button') as HTMLButtonElement
    expect(open.getAttribute('aria-label')).toBe('打开此会话的原生 CLI：Claude，运行中')
    await act(async () => { open.click(); await tick(10) })
    expect(props.openNative).toHaveBeenCalledTimes(1)
    expect(props.launchNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('ignores exited or cleaning rows for this session and keeps the creation chooser', async () => {
    const inv = inventory([
      { sessionId: 's-new', preset: 'claude', status: 'exited', exitCode: 7 },
      { sessionId: 's-new', preset: 'codex', status: 'cleaning' },
      { sessionId: 'another-session', preset: 'agy', status: 'running' },
    ])
    const { root, props, select } = await renderOption({ inventory: inv })
    expect(host!.querySelector('[data-native-cli-new-session="existing"]')).toBeNull()
    expect(select().value).toBe('')
    expect(props.launchNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })

  it('renders nothing and reads no inventory for a session that is no longer a new blank', async () => {
    const { root, props } = await renderOption({ useSessions: session(false) })
    expect(host!.innerHTML).toBe('')
    expect(props.inventory.refresh).not.toHaveBeenCalled()
    expect(props.launchNative).not.toHaveBeenCalled()
    await act(async () => root.unmount())
  })
})

describe('createNativeCliForSession', () => {
  function fixture(phase = 'idle') {
    const state: { phase: string; error: string | null } = { phase, error: null }
    const view = {
      getSnapshot: () => state,
      refresh: vi.fn(async () => {}),
      launch: vi.fn(async () => { state.phase = 'running' }),
      dispose: vi.fn(),
    }
    const createNative = vi.fn(() => view)
    const refreshInventory = vi.fn(async () => true)
    const selectPanel = vi.fn(() => true)
    return { state, view, createNative, refreshInventory, selectPanel }
  }

  it('refreshes, launches once, reveals the central workspace and releases only the client view', async () => {
    const f = fixture()
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'claude')
    expect(result).toEqual({ ok: true })
    expect(f.createNative).toHaveBeenCalledWith('s-new')
    expect(f.view.refresh).toHaveBeenCalledTimes(1)
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.view.launch).toHaveBeenCalledWith('claude')
    expect(f.selectPanel).toHaveBeenCalledWith('native-cli')
    expect(f.refreshInventory).toHaveBeenCalledTimes(1)
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('opens a terminal already running for this session without calling launch again', async () => {
    const f = fixture('idle')
    f.view.refresh.mockImplementation(async () => { f.state.phase = 'running' })
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'codex')
    expect(result).toEqual({ ok: true })
    expect(f.view.launch).not.toHaveBeenCalled()
    expect(f.selectPanel).toHaveBeenCalledWith('native-cli')
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('treats the normal post-launch stream handshake as created and reveals the workspace', async () => {
    const f = fixture()
    f.view.launch.mockImplementation(async () => { f.state.phase = 'unknown' })
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'claude')
    expect(result).toEqual({ ok: true })
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.selectPanel).toHaveBeenCalledWith('native-cli')
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('reports when the launched workspace cannot be selected and still releases its client view', async () => {
    const f = fixture()
    f.selectPanel.mockReturnValue(false)
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'claude')
    expect(result).toEqual({ ok: false, error: '当前客户端无法打开原生 CLI 主画布' })
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('surfaces Host launch refusal without switching panels and releases its client view', async () => {
    const f = fixture()
    f.view.launch.mockImplementation(async () => { f.state.phase = 'failed'; f.state.error = 'Host 拒绝启动' })
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'agy')
    expect(result).toEqual({ ok: false, error: 'Host 拒绝启动' })
    expect(f.selectPanel).not.toHaveBeenCalled()
    expect(f.refreshInventory).not.toHaveBeenCalled()
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('rejects an unknown preset before creating any client or Host operation', async () => {
    const f = fixture()
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'unknown')
    expect(result.ok).toBe(false)
    expect(f.createNative).not.toHaveBeenCalled()
    expect(f.selectPanel).not.toHaveBeenCalled()
  })

  it('still lets the Host answer launch when the preceding read-only refresh failed', async () => {
    const f = fixture()
    f.view.refresh.mockImplementation(async () => { f.state.phase = 'failed'; f.state.error = 'list timeout' })
    f.view.launch.mockImplementation(async () => { f.state.phase = 'running'; f.state.error = null })
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'claude')
    expect(result).toEqual({ ok: true })
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.view.launch).toHaveBeenCalledWith('claude')
    expect(f.selectPanel).toHaveBeenCalledWith('native-cli')
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })

  it('reports a thrown launch error once and still disposes the temporary view', async () => {
    const f = fixture()
    f.view.launch.mockRejectedValueOnce(new Error('network unavailable'))
    const result = await createNativeCliForSession({
      createNative: f.createNative, refreshInventory: f.refreshInventory, selectPanel: f.selectPanel,
    }, 's-new', 'claude')
    expect(result).toEqual({ ok: false, error: 'network unavailable' })
    expect(f.view.launch).toHaveBeenCalledTimes(1)
    expect(f.selectPanel).not.toHaveBeenCalled()
    expect(f.view.dispose).toHaveBeenCalledTimes(1)
  })
})
