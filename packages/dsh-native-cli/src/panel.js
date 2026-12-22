/** Native CLI dock. Plain React/createElement so it can be mounted by the existing Web runtime. */
import React from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { isRawModeExitShortcut, presets, terminalKeyData } from './panel-core.js'
import { terminalOutputDelta } from './terminal-render.js'
import { xtermCss } from './xterm-style.js'

const h = React.createElement
const noSubscribe = () => () => {}
const noSnapshot = () => null

/** The view owns its subscription. A parent does not have to inject a hook. */
function useTerminalView(view) {
  return React.useSyncExternalStore(
    view ? view.subscribe : noSubscribe,
    view ? view.getSnapshot : noSnapshot,
  )
}

/** Mounting the panel is opt-in; it never runs a CLI on conversation open. */
export function NativeCliDock({ sessionId, createNative, parentView, initialOpen = false }) {
  const [open, setOpen] = React.useState(initialOpen)
  const [ownedView, setOwnedView] = React.useState(null)
  const [draft, setDraft] = React.useState('')
  const [rawMode, setRawMode] = React.useState(false)
  const [showHandoff, setShowHandoff] = React.useState(false)
  const [resuming, setResuming] = React.useState(false)
  const inputRef = React.useRef(null)
  const outputRef = React.useRef(null)
  const screenApiRef = React.useRef(null)
  const view = parentView ?? ownedView
  const state = useTerminalView(view)
  React.useEffect(() => {
    if (!createNative || parentView || !open || !sessionId) return
    const panel = createNative(sessionId)
    setOwnedView(panel)
    void panel.refresh()
    return () => {
      setOwnedView(current => current === panel ? null : current)
      panel.dispose()
    }
  }, [open, sessionId, createNative, parentView])
  const fitTerminal = () => {
    // Resolve the live screen and view at click time. Folding the panel can
    // dispose an xterm instance while the Host process remains running.
    const node = outputRef.current
    const api = screenApiRef.current
    const latest = view?.getSnapshot?.() ?? state
    if (!node || !api?.terminal || !view || typeof view.resize !== 'function' || latest?.phase !== 'running') return
    if (node.clientWidth < 160 || node.clientHeight < 120) return
    let proposed
    try { proposed = api.fit.proposeDimensions() } catch { return }
    if (!proposed || !Number.isInteger(proposed.cols) || !Number.isInteger(proposed.rows)
      || proposed.cols < 2 || proposed.cols > 1000 || proposed.rows < 1 || proposed.rows > 500) return
    // Only propose. The local emulator keeps its last confirmed grid until the
    // Host accepts this request; stale/failed replies therefore cannot silently
    // leave the visible terminal dimensions ahead of what the PTY was told.
    void view.resize(proposed.cols, proposed.rows).catch(() => {})
  }
  return h('section', { 'data-native-cli-panel': true, 'aria-label': '原生 CLI 终端' },
    h('button', { type: 'button', onClick: () => setOpen(value => !value) }, open ? '收起终端' : '原生 CLI 终端'),
    open && h('div', null,
      !sessionId && h('p', null, '打开一个项目会话后可使用终端。'),
      presets.map(p => h('button', {
        key: p.id, type: 'button', disabled: !view || !sessionId,
        onClick: () => { void view?.launch(p.id) },
      }, p.name)),
      h('button', {
        type: 'button', 'aria-pressed': rawMode, 'data-native-cli-keymode': rawMode ? 'raw' : 'line',
        onClick: () => { setRawMode(!rawMode); setShowHandoff(rawMode); setDraft(''); if (!rawMode) inputRef.current?.focus() },
      }, rawMode ? '按键直传：开' : '按键直传：关'),
      rawMode && h('small', { 'data-native-cli-keyhint': true },
        '按键立即发送；按 Ctrl+Shift+Backspace 退出直传，再可用 Tab 切换控件。关闭后可用整行输入和粘贴。Alt/Meta 快捷键与输入法组合保留给浏览器。'),
      !rawMode && showHandoff && h('small', { 'data-native-cli-modehint': true, role: 'note' },
        '已停止直传；此前发送的按键可能仍留在 CLI 输入行。请先核对终端内容，再决定是否按 Enter。'),
      h('input', {
        ref: inputRef,
        'aria-label': '发送到原生 CLI', placeholder: '直接输入终端按键或命令',
        autoComplete: 'off', spellCheck: false, readOnly: rawMode,
        value: draft, onChange: e => setDraft(e.target.value),
        onKeyDown: e => {
          if (rawMode) {
            const event = e.nativeEvent
            if (isRawModeExitShortcut(event)) {
              e.preventDefault(); e.stopPropagation()
              setRawMode(false)
              setShowHandoff(true)
              setDraft('')
              return
            }
            const latest = view?.getSnapshot?.() ?? state
            if (latest?.phase !== 'running' || latest.inputPaused) return
            const data = terminalKeyData(event)
            if (data !== null) {
              e.preventDefault(); e.stopPropagation()
              void view?.input(data)
            }
            return
          }
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            const latest = view?.getSnapshot?.() ?? state
            if (latest?.phase !== 'running' || latest.inputPaused) return
            e.preventDefault()
            void view?.input(e.ctrlKey ? draft + '\n' : draft + '\r')
            setDraft('')
            setShowHandoff(false)
          }
        },
      }),
      h('button', { type: 'button', disabled: !view, onClick: () => { void view?.close() } }, '关闭终端进程'),
      state?.phase === 'running' && state.inputPaused && h('div', { 'data-native-cli-input-paused': true, role: 'alert' },
        h('span', null, '终端仍在运行，输入已暂停；先确认它仍可接收按键。'),
        h('button', {
          type: 'button', disabled: resuming,
          onClick: async () => {
            setResuming(true)
            try { if (await view?.resumeInput?.()) inputRef.current?.focus() } catch { /* the view retains the observable error */ }
            finally { setResuming(false) }
          },
        }, resuming ? '正在向宿主核验终端状态…' : '确认终端仍在运行，恢复输入')),
      state?.phase === 'running' && h('div', { 'data-native-cli-size-controls': true },
        Number.isInteger(state.cols) && Number.isInteger(state.rows)
          && h('small', { 'data-native-cli-size': true }, `终端尺寸：${state.cols} × ${state.rows}`),
        h('button', { type: 'button', 'data-native-cli-fit': true, onClick: fitTerminal }, '适配终端尺寸')),
      state?.resizeError && h('small', { 'data-native-cli-resize-error': true, role: 'alert' }, `终端尺寸调整未确认：${state.resizeError}`),
      h(NativeOutput, { state, outputRef, screenApiRef }),
    ),
  )
}

/** An independent right-side tab, not the existing shell terminal or Chat. */
export const NATIVE_PAGE_ID = 'native-cli.terminal'
export function NativeTerminalTab({ sessionId, createNative }) {
  const view = React.useMemo(() => createNative ? createNative(sessionId) : null, [sessionId, createNative])
  React.useEffect(() => {
    if (!view) return
    void view.refresh()
    return () => { view.dispose() }
  }, [view])
  return h('div', { 'data-native-cli-page': true, style: { padding: 12 } },
    h(NativeCliDock, { sessionId, createNative, parentView: view, initialOpen: true }))
}

let xtermStyleInstalled = false
function installXtermStyle() {
  if (xtermStyleInstalled || typeof document === 'undefined') return
  const style = document.createElement('style')
  style.id = 'dsh-native-cli-xterm-style'
  style.textContent = xtermCss
  document.head.appendChild(style)
  xtermStyleInstalled = true
}

/** Output is parsed by a read-only emulator. No onData subscription exists:
 *  mouse/TUI replies and terminal keystrokes never become Host writes. */
function NativeScreen({ text, revision, cols, rows, screenApiRef }) {
  const hostRef = React.useRef(null)
  React.useEffect(() => {
    const host = hostRef.current
    if (!host) return
    installXtermStyle()
    const terminal = new Terminal({
      cols: Number.isInteger(cols) ? cols : 80, rows: Number.isInteger(rows) ? rows : 24,
      disableStdin: true, convertEol: false, cursorBlink: false, allowProposedApi: false,
      fontFamily: 'Consolas, "Cascadia Mono", monospace', fontSize: 13, lineHeight: 1.15,
      scrollback: 5000, scrollOnUserInput: false,
      theme: { background: '#15171c', foreground: '#e6e6e6', cursor: '#e6e6e6', selectionBackground: '#44536b' },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    const api = { terminal, fit, text: '', revision: -1 }
    screenApiRef.current = api
    // React StrictMode runs setup -> cleanup -> setup again. A replacement
    // emulator starts with its own cursor. An effect belonging to an older
    // revision can then be ignored instead of moving the shared cursor back.
    if (text) terminal.write(text)
    api.text = text
    api.revision = revision
    return () => {
      if (screenApiRef.current?.terminal === terminal) screenApiRef.current = null
      terminal.dispose()
    }
  }, [screenApiRef])
  React.useEffect(() => {
    const api = screenApiRef.current
    if (!api?.terminal || revision <= api.revision) return
    const delta = terminalOutputDelta(api.text, text)
    const terminal = api.terminal
    if (delta.reset) terminal.reset()
    if (delta.write) terminal.write(delta.write)
    api.text = text
    api.revision = revision
  }, [text, revision, screenApiRef])
  React.useEffect(() => {
    const terminal = screenApiRef.current?.terminal
    if (!terminal || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1) return
    if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows)
  }, [cols, rows, screenApiRef])
  return h('div', { ref: hostRef, 'aria-label': '只读终端画面', role: 'group', style: { height: '100%', width: '100%' } })
}

function NativeOutput({ state, outputRef, screenApiRef }) {
  if (!state) return null
  const phaseText = { idle: '未启动', starting: '正在启动', clearing: '正在等待宿主确认进程回收', running: '原生终端运行中', exited: `CLI 已退出：${state.exitCode ?? '未知'}`, closed: '终端已关闭（退出码未确认）', failed: '操作未完成或失败，确认后方可重新操作' }[state.phase] ?? state.phase
  return h('div', null,
    h('p', { role: 'status' }, state.error ?? (state.phase === 'running' && state.inputPaused
      ? `输入已暂停：${state.inputError ?? '终端写入未确认'}` : phaseText)),
    h('div', { ref: outputRef, 'data-native-cli-output': true, 'data-native-cli-render-epoch': state.renderEpoch,
      style: { background: '#15171c', padding: '6px', height: '40vh', minHeight: '220px', overflow: 'hidden', boxSizing: 'content-box' } },
      !state.text && ['idle', 'starting'].includes(state.phase)
        ? h('span', { style: { color: '#a9b1bf' } }, '尚无终端输出')
        : h(NativeScreen, { key: state.renderEpoch, text: state.text, revision: state.outputRevision, cols: state.cols, rows: state.rows, screenApiRef })),
  )
}
