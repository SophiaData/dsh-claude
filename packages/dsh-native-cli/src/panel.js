/** Native CLI dock. Plain React/createElement so it can be mounted by the existing Web runtime. */
import React from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import {
  isRawModeExitShortcut, presets, terminalClipboardShortcut, terminalFindShortcut, terminalKeyData,
} from './panel-core.js'
import { findTerminalMatch } from './terminal-find.js'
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
export function NativeCliDock({ sessionId, createNative, parentView, initialOpen = false, inventory, openRelatedSession, observeTerminal, controlTerminal,
  allowLaunch = true, showInventory = true, sessionOwned = false, nativeSurface = false }) {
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
  const inventoryState = React.useSyncExternalStore(
    inventory ? inventory.subscribe : noSubscribe,
    inventory ? inventory.getSnapshot : noSnapshot,
  )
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
  React.useEffect(() => {
    if (!open || !inventory) return
    // Opening or a visible own-terminal phase change may alter Host inventory.
    // Output revisions do not: this query is never driven by terminal bytes.
    void inventory.refresh()
  }, [open, inventory, sessionId, state?.phase])
  React.useEffect(() => {
    if (!open || !inventory || typeof window === 'undefined' || typeof document === 'undefined') return
    // Other sessions can change while this panel is visible. Refresh when the
    // user returns to this window, not continuously or while it is hidden.
    const onFocus = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void inventory.refresh()
    }
    const onVisibility = () => { if (document.visibilityState !== 'hidden') void inventory.refresh() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [open, inventory])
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
  React.useEffect(() => {
    if (!nativeSurface || !open || state?.phase !== 'running' || typeof window === 'undefined') return
    const node = outputRef.current
    if (!node) return
    let frame = 0
    const schedule = () => {
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(fitTerminal)
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(node)
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [nativeSurface, open, state?.phase, view, sessionId])
  if (nativeSurface) return h('section', {
    'data-native-cli-panel': true, 'data-native-cli-session-owned': sessionOwned ? 'true' : 'false',
    'data-native-cli-native-surface': true, 'aria-label': '此会话的原生 CLI 终端',
  }, h(NativeOutput, { state, outputRef, screenApiRef, view, identity: sessionId ?? '', interactive: true }))
  return h('section', { 'data-native-cli-panel': true, 'data-native-cli-session-owned': sessionOwned ? 'true' : 'false', 'aria-label': '此会话的原生 CLI 终端' },
    h('button', { type: 'button', onClick: () => setOpen(value => !value) }, open ? '收起终端' : '原生 CLI 终端'),
    open && h('div', null,
      !sessionId && h('p', null, '打开一个项目会话后可使用终端。'),
      allowLaunch && presets.map(p => h('button', {
        key: p.id, type: 'button', 'data-native-cli-preset': p.id, disabled: !view || !sessionId,
        onClick: () => { void Promise.resolve(view?.launch(p.id)).then(() => inventory?.refresh(), () => inventory?.refresh()) },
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
      h('button', { type: 'button', 'data-native-cli-close': true, disabled: !view, onClick: () => { void Promise.resolve(view?.close()).then(() => inventory?.refresh(), () => inventory?.refresh()) } }, '关闭终端进程'),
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
      h(NativeOutput, { key: `${sessionId ?? ''}:${state?.renderEpoch ?? 'none'}:${viewKey(view)}`,
        state, outputRef, screenApiRef, view, identity: sessionId ?? '' }),
      inventory && showInventory && h(NativeInventory, { snapshot: inventoryState, sessionId, onRefresh: () => { void inventory.refresh() },
        onOpenSession: openRelatedSession, observeTerminal, controlTerminal }),
    ),
  )
}

/** An independent right-side tab, not the existing shell terminal or Chat. */
export const NATIVE_PAGE_ID = 'native-cli.terminal'
export function NativeTerminalTab({ sessionId, createNative, inventory, openRelatedSession, observeTerminal, controlTerminal }) {
  const [owned, setOwned] = React.useState(null)
  React.useEffect(() => {
    if (!createNative || !sessionId) return
    // The tab owns the controller for its full lifetime, not for one visual
    // open state. Collapsing the body only unmounts the view; it must not
    // abort a pending launch or discard input-pause/replay state.
    const lease = createNative(sessionId)
    setOwned({ lease, sessionId, createNative })
    void lease.refresh()
    return () => {
      setOwned(current => current?.lease === lease ? null : current)
      lease.dispose()
    }
  }, [sessionId, createNative])
  const view = owned && owned.sessionId === sessionId && owned.createNative === createNative ? owned.lease : null
  return h('div', { 'data-native-cli-page': true, style: { padding: 12 } },
    view && h(NativeCliDock, { sessionId, parentView: view, initialOpen: true, inventory, openRelatedSession, observeTerminal, controlTerminal }))
}

let xtermStyleInstalled = false
const screenViewKeys = new WeakMap()
let nextScreenViewKey = 0
function viewKey(view) {
  if (!view || typeof view !== 'object') return 'none'
  let key = screenViewKeys.get(view)
  if (!key) { key = ++nextScreenViewKey; screenViewKeys.set(view, key) }
  return key
}
function installXtermStyle() {
  if (xtermStyleInstalled || typeof document === 'undefined') return
  const style = document.createElement('style')
  style.id = 'dsh-native-cli-xterm-style'
  style.textContent = xtermCss
  document.head.appendChild(style)
  xtermStyleInstalled = true
}

function isActiveScreen(screenApiRef, target) {
  return !target.disposed && screenApiRef.current === target
}

function browserClipboard() {
  try { return typeof navigator === 'undefined' ? undefined : navigator.clipboard } catch { return undefined }
}

function canPasteToView(view) {
  try {
    const latest = typeof view?.getSnapshot === 'function' ? view.getSnapshot() : undefined
    return latest?.phase === 'running' && !latest.inputPaused
  } catch { return false }
}

async function copyTerminalSelection(target, screenApiRef, onClipboardNotice) {
  let selection
  try { selection = target.terminal.getSelection() } catch { return }
  if (typeof selection !== 'string' || !selection) return
  const clipboard = browserClipboard()
  if (typeof clipboard?.writeText !== 'function') {
    if (isActiveScreen(screenApiRef, target)) onClipboardNotice('无法复制终端选区：当前窗口没有可用的剪贴板写入权限')
    return
  }
  try { await clipboard.writeText(selection) } catch {
    if (isActiveScreen(screenApiRef, target)) onClipboardNotice('无法复制终端选区：请检查浏览器或桌面窗口的剪贴板权限')
    return
  }
  if (isActiveScreen(screenApiRef, target)) onClipboardNotice('')
}

async function pasteTerminalClipboard(target, view, screenApiRef, onClipboardNotice) {
  if (!canPasteToView(view)) return
  const clipboard = browserClipboard()
  if (typeof clipboard?.readText !== 'function') {
    if (isActiveScreen(screenApiRef, target)) onClipboardNotice('无法粘贴到终端：当前窗口没有可用的剪贴板读取权限')
    return
  }
  let text
  try { text = await clipboard.readText() } catch {
    if (isActiveScreen(screenApiRef, target)) onClipboardNotice('无法粘贴到终端：请检查浏览器或桌面窗口的剪贴板权限')
    return
  }
  // The clipboard read may wait for user permission. Never deliver stale text
  // after the screen, input state or Session changed in the meantime.
  if (!isActiveScreen(screenApiRef, target) || typeof text !== 'string' || !text) return
  if (!canPasteToView(view)) return
  target.terminal.paste(text)
  if (isActiveScreen(screenApiRef, target)) onClipboardNotice('')
}

/** Read-only observation by default. The explicit native-surface path forwards
 *  the emulator's own keyboard data to this session's PTY. */
function NativeScreen({ view, epoch, revision, cols, rows, screenApiRef, onNotice, onClipboardNotice, onFindRequested, interactive = false, onInput }) {
  const hostRef = React.useRef(null)
  const inputRef = React.useRef(null)
  inputRef.current = interactive ? onInput : null
  const dimsRef = React.useRef({ cols, rows })
  dimsRef.current = { cols, rows }
  React.useEffect(() => {
    const host = hostRef.current
    if (!host || !view || typeof view.readOutput !== 'function') return
    onNotice('')
    installXtermStyle()
    let current
    const disposeApi = (old) => {
      if (!old || old.disposed) return
      old.disposed = true
      if (screenApiRef.current === old) screenApiRef.current = null
      old.terminal.dispose()
    }
    const create = () => {
      const { cols: initialCols, rows: initialRows } = dimsRef.current
      const terminal = new Terminal({
        cols: Number.isInteger(initialCols) ? initialCols : 80, rows: Number.isInteger(initialRows) ? initialRows : 24,
        disableStdin: !interactive, convertEol: false, cursorBlink: interactive, allowProposedApi: false,
        fontFamily: 'Consolas, "Cascadia Mono", monospace', fontSize: 13, lineHeight: 1.15,
        scrollback: 5000, scrollOnUserInput: false,
        theme: { background: '#15171c', foreground: '#e6e6e6', cursor: '#e6e6e6', selectionBackground: '#44536b' },
      })
      const fit = new FitAddon()
      terminal.loadAddon(fit)
      const target = { terminal, fit, offset: 0, writing: false, disposed: false, source: view, epoch, sync: undefined }
      if (!interactive) {
        // Read-only observation must not trap keyboard navigation.
        terminal.attachCustomKeyEventHandler(() => false)
      } else {
        terminal.attachCustomKeyEventHandler(event => {
          const action = terminalClipboardShortcut(event) ?? (terminalFindShortcut(event) ? 'find' : null)
          if (!action) return true
          if (event.type === 'keydown') {
            // Returning false stops xterm from also encoding this chord into
            // PTY input. The browser must not open its own copy/paste UI.
            event.preventDefault()
            event.stopPropagation()
            if (!event.repeat) {
              if (action === 'copy') void copyTerminalSelection(target, screenApiRef, onClipboardNotice)
              else if (action === 'paste') void pasteTerminalClipboard(target, view, screenApiRef, onClipboardNotice)
              else onFindRequested?.()
            }
          }
          return false
        })
        terminal.onData(data => inputRef.current?.(data))
      }
      terminal.open(host)
      if (terminal.textarea) terminal.textarea.tabIndex = interactive ? 0 : -1
      if (interactive) terminal.focus()
      target.sync = () => pump(target, false)
      current = target
      screenApiRef.current = target
      pump(target, true)
    }
    const pump = (target, initial) => {
      if (target.disposed || target.writing || screenApiRef.current !== target) return
      const reply = view.readOutput(epoch, initial ? null : target.offset)
      if (!reply || reply.epoch !== epoch) return
      if (reply.reset && !initial) {
        // The reader is behind the retained window. Never splice a tail into
        // the existing parser: replace the emulator so its async write queue
        // and partial escaping state cannot leak into the new screen.
        disposeApi(target)
        create()
        onNotice('只读回放缺少较早的终端输出；已重建只读画面，当前显示可能不完整，请勿仅据画面判断 CLI 状态。')
        return
      }
      target.offset = reply.offset
      if (reply.truncated) onNotice('较早的终端输出已超出只读回放缓冲，当前画面可能不完整，请勿仅据画面判断 CLI 状态。')
      if (!reply.text) { target.offset = reply.end; return }
      target.offset = reply.end
      target.writing = true
      target.terminal.write(reply.text, () => {
        target.writing = false
        if (target.disposed || screenApiRef.current !== target) return
        // Pull whatever arrived while xterm parsed. React may have skipped
        // intermediate revisions; the cumulative offset never skips data.
        pump(target, false)
      })
    }
    create()
    return () => {
      disposeApi(current)
    }
  }, [view, epoch, screenApiRef, onNotice, onClipboardNotice, onFindRequested, interactive])
  React.useEffect(() => {
    const api = screenApiRef.current
    if (!api?.sync || api.disposed || api.source !== view || api.epoch !== epoch) return
    api.sync()
  }, [revision, view, epoch, screenApiRef])
  React.useEffect(() => {
    const terminal = screenApiRef.current?.terminal
    if (!terminal || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1) return
    if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows)
  }, [cols, rows, screenApiRef])
  return h('div', { ref: hostRef, 'aria-label': interactive ? '原生 CLI 交互终端' : '只读终端画面', role: 'group',
    title: interactive ? '查找：Ctrl+Shift+F（macOS ⌘F）；复制选区：Ctrl+Shift+C 或 Ctrl+Insert（macOS ⌘C）；粘贴：Ctrl+Shift+V 或 Shift+Insert（macOS ⌘V）' : undefined,
    style: interactive ? { height: '100%', minHeight: 0, width: '100%' } : { minHeight: '100%', width: '100%' } })
}

function NativeInventory({ snapshot, sessionId, onRefresh, onOpenSession, observeTerminal, controlTerminal }) {
  const rows = snapshot?.rows ?? []
  const [navigationError, setNavigationError] = React.useState('')
  const [watched, setWatched] = React.useState(null)
  const canOpenSession = typeof onOpenSession === 'function'
  const canObserve = typeof observeTerminal === 'function'
  const watching = watched && rows.find(row => row.terminalId === watched.terminalId) || null
  const openSession = row => {
    setNavigationError('')
    try {
      const result = onOpenSession(row.sessionId)
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).then(message => {
          setNavigationError(typeof message === 'string' ? message : '')
        }, () => { setNavigationError('无法打开所属会话，请先从 DSH 会话列表选择') })
        return
      }
      setNavigationError(typeof result === 'string' ? result : '')
    } catch {
      setNavigationError('无法打开所属会话，请先从 DSH 会话列表选择')
    }
  }
  return h('section', { 'data-native-cli-inventory': true, 'aria-label': '共享终端清单（只读）',
    'aria-busy': snapshot?.loading ? 'true' : 'false', style: { marginTop: '12px', whiteSpace: 'normal' } },
    h('h3', { style: { fontSize: 'small', margin: '0 0 4px' } }, `共享终端清单（只读） · ${rows.length}`),
    h('button', { type: 'button', 'data-native-cli-inventory-refresh': true, disabled: !!snapshot?.loading,
      onClick: onRefresh }, snapshot?.loading ? '正在刷新…' : '刷新终端清单'),
    snapshot?.error && h('p', { 'data-native-cli-inventory-error': true, role: 'status', style: { color: '#8a5a00' } },
      snapshot.loaded ? (rows.length ? `本次刷新失败，以下为上次结果：${snapshot.error}`
        : `本次刷新失败，上次结果为空（不代表当前为空）：${snapshot.error}`) : `终端清单暂不可用：${snapshot.error}`),
    snapshot?.loading && !snapshot.loaded && h('p', null, '正在读取宿主终端清单…'),
    snapshot?.loaded && !rows.length && !snapshot.loading && !snapshot.error
      && h('p', { 'data-native-cli-inventory-empty': true }, '宿主当前没有已归属的原生终端。'),
    rows.length > 0 && h('ul', { 'data-native-cli-inventory-rows': true, style: { paddingLeft: '18px', margin: '6px 0' } },
      rows.map(row => {
        const current = row.sessionId === sessionId
        const status = ({ running: '运行中', exited: '已退出', cleaning: '清理中' })[row.status] ?? row.status
        const exit = row.status === 'exited' ? `（退出码 ${row.exitCode ?? '未确认'}）` : ''
        const preset = presets.find(p => p.id === row.preset)?.name ?? row.preset
        return h('li', { key: row.terminalId, 'data-native-cli-inventory-row': row.terminalId,
          'data-native-cli-inventory-current': current ? 'true' : 'false' },
          `${preset} · PID ${row.pid} · ${status}${exit} · ${row.cols} × ${row.rows} · ${current ? '当前会话' : '其他已归属会话'}`,
          h('div', null, h('small', null, row.cwd)),
          !current && canObserve && h('button', {
            type: 'button', 'data-native-cli-inventory-observe': row.terminalId,
            'aria-pressed': watched?.terminalId === row.terminalId ? 'true' : 'false',
            'aria-label': `${watched?.terminalId === row.terminalId ? '停止只读观察' : '只读观察'}：${preset} · PID ${row.pid}`,
            onClick: () => setWatched(watched?.terminalId === row.terminalId ? null : row),
          }, watched?.terminalId === row.terminalId ? '停止只读观察' : '只读观察'),
          !current && canOpenSession && h('button', {
            type: 'button', 'data-native-cli-inventory-open': row.terminalId,
            'aria-label': `转到所属会话：${preset} · PID ${row.pid}`,
            title: '切回原会话并显示其原生终端；不启动、关闭或向终端发送输入',
            onClick: () => openSession(row),
          }, '转到所属会话'))
      })),
    canOpenSession && rows.some(row => row.sessionId !== sessionId)
      && h('small', { 'data-native-cli-inventory-navigation-hint': true }, '“转到所属会话”会显示那里的原生终端，不控制终端；“只读观察”只查看输出，不发送输入。'),
    watching && canObserve && h(NativeObservedTerminal, { key: watching.terminalId, row: watching, observeTerminal, controlTerminal }),
    navigationError && h('p', { 'data-native-cli-inventory-navigation-error': true, role: 'alert' },
      navigationError),
  )
}

function NativeObservedTerminal({ row, observeTerminal, controlTerminal }) {
  const [view, setView] = React.useState(null)
  const [leaseError, setLeaseError] = React.useState('')
  const [controlRequested, setControlRequested] = React.useState(false)
  const state = useTerminalView(view)
  const outputRef = React.useRef(null)
  const screenApiRef = React.useRef(null)
  React.useEffect(() => {
    let source
    setLeaseError('')
    try {
      source = controlRequested ? controlTerminal(row) : observeTerminal(row)
      setView(source)
      void source.refresh()
    } catch {
      setLeaseError(controlRequested ? '接管输入无法打开' : '只读观察无法打开')
    }
    return () => {
      setView(current => current === source ? null : current)
      source?.dispose()
    }
  }, [row.terminalId, row.sessionId, observeTerminal, controlTerminal, controlRequested])
  const preset = presets.find(p => p.id === row.preset)?.name ?? row.preset
  const isControl = controlRequested && !!view && typeof view.input === 'function'
  return h('section', {
    'data-native-cli-inventory-observation': row.terminalId,
    ...(isControl ? { 'data-native-cli-control-observation': row.terminalId } : {}),
    'aria-label': isControl ? `正在接管输入：${preset} · PID ${row.pid}` : `只读观察：${preset} · PID ${row.pid}`,
  },
  h('strong', null, `${isControl ? '正在接管输入' : '只读观察'} · ${preset} · PID ${row.pid}`),
  controlRequested && h('button', { type: 'button', 'data-native-cli-control-exit': true,
    onClick: () => setControlRequested(false) }, '退出接管，返回只读观察'),
  leaseError ? h('p', { role: 'status' }, leaseError) : state
    ? h(React.Fragment, null,
      h(NativeOutput, { state, outputRef, screenApiRef, view, identity: `${isControl ? '接管' : '观察'}:${row.terminalId}` }),
      isControl && h(NativeRemoteInput, { key: row.terminalId, view, state }),
      !isControl && controlRequested && h('p', { role: 'status' }, '正在打开接管输入…'),
      !controlRequested && state.phase === 'running' && typeof controlTerminal === 'function'
        && h('button', { type: 'button', 'data-native-cli-inventory-take-control': row.terminalId,
          'aria-label': `接管输入：${preset} · PID ${row.pid}`,
          onClick: () => setControlRequested(true) }, '接管输入'),
      !controlRequested && state.phase === 'running' && typeof controlTerminal === 'function'
        && h('small', { 'data-native-cli-inventory-control-hint': true },
          '接管后可从当前视图向该终端发送文本；不会启动、调整尺寸或关闭它。退出接管只释放本视图，不关闭原终端。'))
    : h('p', { role: 'status' }, '正在打开只读观察…'))
}

function NativeRemoteInput({ view, state }) {
  const [draft, setDraft] = React.useState('')
  const [resuming, setResuming] = React.useState(false)
  const inputRef = React.useRef(null)
  const enabled = typeof view?.input === 'function' && state?.phase === 'running' && !state.inputPaused
  const send = text => {
    if (!enabled) return
    // The controller reports rejected writes through inputPaused/inputError.
    // Keep the draft on either a rejected promise or a Host write failure so
    // the user can retry after explicitly confirming the same terminal.
    void (async () => {
      try {
        await view.input(text)
        if (view.getSnapshot?.()?.inputPaused) return
        setDraft('')
        inputRef.current?.focus()
      } catch {
        // The retained snapshot renders the pause/error; never discard text.
      }
    })()
  }
  return h('div', { 'data-native-cli-control-input': true },
    h('small', { 'data-native-cli-control-warning': true, role: 'note' },
      '输入只发送到上方这个其他会话的原生终端，不在此启动、调整尺寸或关闭它。原会话仍保留自己的输入入口，请勿同时键入；退出接管只释放本视图，不关闭原终端。'),
    h('input', { ref: inputRef, 'aria-label': '发送到接管的其他原生 CLI',
      placeholder: '输入文本；回车发送', autoComplete: 'off', spellCheck: false,
      'data-native-cli-control-text': true, disabled: !enabled, value: draft,
      onChange: e => setDraft(e.target.value),
      onKeyDown: e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          if (!enabled) return
          e.preventDefault()
          send(e.ctrlKey ? draft + '\n' : draft + '\r')
        }
      },
    }),
    h('button', { type: 'button', 'data-native-cli-control-send-enter': true, disabled: !enabled,
      onClick: () => send(draft + '\r') }, '发送并回车'),
    h('button', { type: 'button', 'data-native-cli-control-send-text': true, disabled: !enabled || !draft,
      onClick: () => send(draft) }, '只发送文本（不追加回车）'),
    state?.phase === 'running' && state.inputPaused && h('div', { 'data-native-cli-control-paused': true, role: 'alert' },
      h('span', null, '向该终端输入已暂停：写入未确认。'),
      h('button', { type: 'button', disabled: resuming, 'data-native-cli-control-resume': true,
        onClick: async () => {
          setResuming(true)
          try { if (await view.resumeInput()) inputRef.current?.focus() } catch { /* the retained snapshot reports the failure */ }
          finally { setResuming(false) }
        } }, resuming ? '正在向宿主核验终端状态…' : '确认同一终端仍在运行，恢复接管输入')))
}

function NativeOutput({ state, outputRef, screenApiRef, view, identity, interactive = false }) {
  const [notice, setNotice] = React.useState('')
  const [clipboardNotice, setClipboardNotice] = React.useState('')
  const [findOpen, setFindOpen] = React.useState(false)
  const [findQuery, setFindQuery] = React.useState('')
  const [findStatus, setFindStatus] = React.useState('')
  const findInputRef = React.useRef(null)
  const findAnchorRef = React.useRef(null)
  const openFind = React.useCallback(() => {
    const input = findInputRef.current
    if (input) { input.focus(); input.select() } else setFindOpen(true)
  }, [])
  React.useEffect(() => {
    if (!findOpen) return
    const input = findInputRef.current
    input?.focus()
    input?.select()
  }, [findOpen])
  React.useEffect(() => {
    setClipboardNotice('')
    findAnchorRef.current = null
    setFindStatus('')
  }, [identity, state?.renderEpoch])
  if (!state) return null
  const sendTypedKeys = interactive && state.phase === 'running' && !state.inputPaused
    ? data => { void Promise.resolve(view?.input(data)).catch(() => {}) }
    : null
  const phaseText = { idle: '未启动', starting: '正在启动', clearing: '正在等待宿主确认进程回收', running: '原生终端运行中', exited: `CLI 已退出：${state.exitCode ?? '未知'}`, closed: '终端已关闭（退出码未确认）', failed: '操作未完成或失败，确认后方可重新操作' }[state.phase] ?? state.phase
  const showsScreen = !(!state.text && ['idle', 'starting'].includes(state.phase))
  const positionFindMatch = (terminal, match) => {
    if (!match) {
      findAnchorRef.current = null
      terminal.clearSelection()
      setFindStatus('未找到')
      return
    }
    const baseY = terminal.buffer.active.baseY
    const target = Math.max(0, Math.min(baseY, match.row - Math.floor(terminal.rows / 2)))
    terminal.scrollToLine(target)
    terminal.select(match.col, match.row, match.length)
    findAnchorRef.current = match
    setFindStatus('')
  }
  const searchFind = (query, direction = 'next') => {
    const api = screenApiRef.current
    if (!api || api.disposed) return
    if (!query) {
      findAnchorRef.current = null
      api.terminal.clearSelection()
      setFindStatus('')
      return
    }
    const terminal = api.terminal
    const match = findTerminalMatch(terminal.buffer.active, terminal.cols, query, direction, findAnchorRef.current)
    positionFindMatch(terminal, match)
  }
  const changeFindQuery = value => {
    findAnchorRef.current = null
    setFindQuery(value)
    setFindStatus('')
    const api = screenApiRef.current
    if (!api || api.disposed) return
    api.terminal.clearSelection()
    if (!value) return
    const terminal = api.terminal
    positionFindMatch(terminal, findTerminalMatch(terminal.buffer.active, terminal.cols, value, 'next', null))
  }
  const closeFind = () => {
    findAnchorRef.current = null
    setFindOpen(false)
    setFindStatus('')
    screenApiRef.current?.terminal?.focus()
  }
  return h('div', { 'data-native-cli-surface': true, 'data-native-cli-phase': state.phase,
    'data-native-cli-input-paused': interactive && state.phase === 'running' && state.inputPaused ? 'true' : undefined },
    h('p', { role: 'status' }, state.error ?? (state.phase === 'running' && state.inputPaused
      ? `输入已暂停：${state.inputError ?? '终端写入未确认'}` : phaseText)),
    findOpen && h('div', { 'data-native-cli-find': true, role: 'search',
      style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '6px 10px',
        background: '#1f2430', color: '#e6e6e6', flex: '0 0 auto',
        font: '12px/1.4 Consolas, "Cascadia Mono", monospace' } },
      h('input', {
        ref: findInputRef, type: 'search', value: findQuery, placeholder: '查找当前终端输出',
        'aria-label': '查找当前终端输出', 'data-native-cli-find-input': true, autoComplete: 'off', spellCheck: false,
        style: { flex: '0 1 260px', minWidth: 0, padding: '3px 6px', color: '#e6e6e6',
          background: '#15171c', border: '1px solid #44536b', outline: 'none' },
        onChange: event => changeFindQuery(event.target.value),
        onKeyDown: event => {
          const native = event.nativeEvent ?? event
          if (native.isComposing || native.keyCode === 229) return
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeFind(); return }
          if (event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation()
            if (findQuery) searchFind(findQuery, event.shiftKey ? 'previous' : 'next')
            return
          }
          if (terminalFindShortcut(native)) {
            event.preventDefault(); event.stopPropagation()
            findInputRef.current?.focus(); findInputRef.current?.select()
          }
        },
      }),
      h('span', { 'data-native-cli-find-status': true, role: 'status', style: { color: '#a9b1bf' } },
        findStatus || 'Enter 下一个 · Shift+Enter 上一个 · Esc 关闭'),
    ),
    // The emulator keeps the Host's confirmed grid. The shared sidebar layout
    // grows with every row and lets the page scroll. The main-canvas stylesheet
    // overrides the 220px floor/overflow there so a short viewport scrolls
    // inside this box instead of clipping rows. Both axes remain reachable.
    h('div', { ref: outputRef, 'data-native-cli-output': true, 'data-native-cli-render-epoch': state.renderEpoch,
      style: { background: '#15171c', padding: '6px', height: 'auto', minHeight: '220px',
        overflow: 'auto', boxSizing: 'content-box' } },
      !showsScreen
        ? h('span', { style: { color: '#a9b1bf' } }, '尚无终端输出')
        : h(NativeScreen, { key: `${identity}:${state.renderEpoch}`, view, epoch: state.renderEpoch,
          revision: state.outputRevision, cols: state.cols, rows: state.rows, screenApiRef,
          onNotice: setNotice, onClipboardNotice: setClipboardNotice,
          onFindRequested: openFind,
          interactive, onInput: sendTypedKeys })),
    showsScreen && notice && h('p', { 'data-native-cli-render-notice': true, role: 'note',
      style: { color: '#8a5a00', margin: '6px 0 0', whiteSpace: 'normal' } }, notice),
    showsScreen && clipboardNotice && h('p', { 'data-native-cli-clipboard-notice': true, role: 'alert',
      style: { color: '#f5c276', margin: '6px 0 0', whiteSpace: 'normal', overflowWrap: 'anywhere' } }, clipboardNotice),
  )
}
