/** Optional native CLI creation on the official blank New Session surface. */
import React from 'react'
import { presets } from './panel-core.js'
import { NATIVE_MAIN_PANEL_ID } from './main-workspace.js'

const h = React.createElement
export const NATIVE_SESSION_CLI_OPTION_ID = 'native-cli-new-session'
// attach() reports `unknown` while the fresh output stream is handshaking;
// the Host has already accepted launch. Do not mistake that normal handshake
// for a failed start or call launch a second time.
const livePhases = new Set(['running', 'starting', 'unknown', 'clearing'])
let installed = false

const newSessionCliCss = `
.dsh-nsi {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  height: 28px;
  padding: 0 4px 0 8px;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  color: var(--dsw-alias-label-secondary, #5b6575);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  line-height: 20px;
  white-space: nowrap;
}
.dsh-nsi:hover, .dsh-nsi:focus-within { background: var(--dsw-alias-interactive-bg-hover, rgba(15, 23, 42, .06)); }
.dsh-nsi[data-pending="true"] { cursor: progress; }
.dsh-nsi-label { color: var(--dsw-alias-label-secondary, #5b6575); }
.dsh-nsi-select {
  max-width: 112px;
  height: 26px;
  padding: 0 1px;
  border: 0;
  outline-offset: 2px;
  background: transparent;
  color: var(--dsw-alias-label-primary, #111827);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.dsh-nsi-select:disabled { opacity: .58; cursor: progress; }
.dsh-nsi-open {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0;
  border: 0;
  outline-offset: 2px;
  border-radius: inherit;
  color: inherit;
  background: transparent;
  font: inherit;
  cursor: pointer;
}
.dsh-nsi-state { color: var(--dsw-alias-label-primary, #111827); }
.dsh-nsi-arrow { color: var(--dsw-alias-label-tertiary, #87909e); font-size: 12px; }
.dsh-nsi-error {
  position: absolute;
  top: calc(100% + 5px);
  right: 0;
  z-index: 30;
  max-width: 280px;
  padding: 5px 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary, #b42318) 30%, var(--dsw-alias-border-l1, #d5d9e0));
  border-radius: 7px;
  color: var(--dsw-alias-state-error-primary, #b42318);
  background: var(--dsw-alias-bg-layer-1, #fff);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: normal;
}
`

export function installNewSessionCliStyle() {
  if (installed || typeof document === 'undefined') return
  if (!document.getElementById('dsh-native-cli-new-session-style')) {
    const style = document.createElement('style')
    style.id = 'dsh-native-cli-new-session-style'
    style.textContent = newSessionCliCss
    document.head.appendChild(style)
  }
  installed = true
}

const messageOf = error => error instanceof Error ? error.message : String(error || '')

/**
 * Create only for the explicitly selected blank Session, then reveal the
 * existing central workspace. A live terminal is reused by NativeCliDock and
 * never launched a second time here. Releasing this short-lived client view
 * only detaches it; the Host owns process lifetime.
 */
export async function createNativeCliForSession({ createNative, refreshInventory, selectPanel }, sessionId, preset) {
  if (!sessionId || !presets.some(item => item.id === preset)) return { ok: false, error: '请选择一个原生 CLI' }
  let view
  try {
    view = createNative(sessionId)
    await view.refresh()
    let state = view.getSnapshot()
    // A read-only refresh failure cannot veto the user's explicit choice. If
    // it found no live terminal, still ask the Host to launch; its reply (or
    // its refusal) is authoritative. Existing live terminals are never relaunched.
    if (!livePhases.has(state?.phase)) {
      await view.launch(preset)
      state = view.getSnapshot()
    }
    if (state?.error) return { ok: false, error: state.error }
    if (!['running', 'starting', 'unknown'].includes(state?.phase)) return { ok: false, error: '原生 CLI 未能启动，请查看终端状态' }
    try { void Promise.resolve(refreshInventory()).catch(() => {}) } catch { /* inventory is advisory; launch already has a Host fact */ }
    if (typeof selectPanel !== 'function') return { ok: false, error: '当前客户端无法打开原生 CLI 主画布' }
    if (selectPanel(NATIVE_MAIN_PANEL_ID) === false) return { ok: false, error: '当前客户端无法打开原生 CLI 主画布' }
    return { ok: true }
  } catch (error) {
    return { ok: false, error: messageOf(error) || '原生 CLI 启动请求失败' }
  } finally {
    try { view?.dispose() } catch { /* the Host owns the terminal, not this client view */ }
  }
}

const statusText = { running: '运行中', exited: '已退出', cleaning: '清理中' }

export function NativeSessionCliOption({ sessionId, useSessions, inventory, launchNative, openNative }) {
  React.useEffect(() => { installNewSessionCliStyle() }, [])
  const blank = useSessions(snapshot => sessionId !== undefined && snapshot?.byId?.[sessionId]?.blank === true)
  const inventorySnapshot = React.useSyncExternalStore(inventory.subscribe, inventory.getSnapshot)
  const [choice, setChoice] = React.useState('')
  const [pending, setPending] = React.useState(null)
  const [error, setError] = React.useState('')
  const sessionRef = React.useRef(sessionId)
  const mountedRef = React.useRef(false)
  const requestRef = React.useRef(0)
  sessionRef.current = sessionId
  React.useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // A late reply from this mount must never alter a replacement option.
      requestRef.current++
    }
  }, [])
  React.useEffect(() => {
    requestRef.current++
    setChoice('')
    setPending(null)
    setError('')
  }, [sessionId])
  React.useEffect(() => {
    if (blank) void inventory.refresh()
  }, [blank, inventory, sessionId])
  if (!blank) return null
  const existing = inventorySnapshot.rows.find(row => row.sessionId === sessionId
    && row.status !== 'exited' && row.status !== 'cleaning')
  if (existing) {
    const name = presets.find(item => item.id === existing.preset)?.name ?? existing.preset
    const status = statusText[existing.status] ?? existing.status
    return h('span', { className: 'dsh-nsi', 'data-native-cli-new-session': 'existing' },
      h('button', { type: 'button', className: 'dsh-nsi-open', onClick: openNative,
        'aria-label': `打开此会话的原生 CLI：${name}，${status}` },
      h('span', { className: 'dsh-nsi-label' }, '原生 CLI'),
      h('span', { className: 'dsh-nsi-state' }, `${name} · ${status}`),
      h('span', { className: 'dsh-nsi-arrow', 'aria-hidden': true }, '→')))
  }
  const choose = async event => {
    const chosenSession = sessionId
    const request = ++requestRef.current
    const preset = event.currentTarget.value
    setError('')
    if (!preset) { setChoice(''); return }
    setChoice(preset)
    setPending(preset)
    let result
    try { result = await launchNative(chosenSession, preset) } catch (failure) { result = { ok: false, error: messageOf(failure) } }
    if (!mountedRef.current || sessionRef.current !== chosenSession || request !== requestRef.current) return
    if (!result?.ok) {
      setChoice('')
      setError(result?.error || '原生 CLI 未能启动')
    }
    setPending(null)
  }
  return h('span', { className: 'dsh-nsi', 'data-native-cli-new-session': 'chooser', 'data-pending': pending === null ? 'false' : 'true' },
    h('span', { className: 'dsh-nsi-label', 'aria-hidden': true }, '原生 CLI'),
    h('select', { className: 'dsh-nsi-select', 'aria-label': '是否为此新会话创建原生 CLI', value: choice,
      disabled: pending !== null, 'aria-busy': pending !== null, title: '为这个新会话创建原生 CLI 终端；默认不创建。', onChange: choose },
    h('option', { value: '' }, '不创建'),
    presets.map(item => h('option', { key: item.id, value: item.id }, item.name))),
    error && h('span', { className: 'dsh-nsi-error', role: 'alert', title: error }, error))
}
