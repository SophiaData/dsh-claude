/** Native CLI dock. Plain React/createElement so it can be mounted by the existing Web runtime. */
import React from 'react'
import { presets, terminalKeyData } from './panel-core.js'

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
        onClick: () => { setRawMode(value => !value); if (!rawMode) setDraft('') },
      }, rawMode ? '按键直传：开' : '按键直传：关'),
      rawMode && h('small', { 'data-native-cli-keyhint': true },
        '按键立即发送；关闭后可用整行输入和粘贴。Alt/Meta 快捷键与输入法组合保留给浏览器。'),
      h('input', {
        'aria-label': '发送到原生 CLI', placeholder: '直接输入终端按键或命令',
        autoComplete: 'off', spellCheck: false,
        value: draft, onChange: e => setDraft(e.target.value),
        onKeyDown: e => {
          if (rawMode) {
            const data = terminalKeyData(e.nativeEvent)
            if (data !== null) {
              e.preventDefault()
              void view?.input(data)
            }
            return
          }
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
            e.preventDefault()
            void view?.input(e.ctrlKey ? draft + '\n' : draft + '\r')
            setDraft('')
          }
        },
      }),
      h('button', { type: 'button', disabled: !view, onClick: () => { void view?.close() } }, '关闭终端进程'),
      h(NativeOutput, { state }),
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

function NativeOutput({ state }) {
  if (!state) return null
  return h('div', null,
    h('p', { role: 'status' }, state.error ?? ({ idle: '未启动', starting: '正在启动', clearing: '正在等待宿主确认进程回收', running: '原生终端运行中', exited: `CLI 已退出：${state.exitCode ?? '未知'}`, closed: '终端已关闭（退出码未确认）', failed: '操作未完成或失败，确认后方可重新操作' }[state.phase] ?? state.phase)),
    h('pre', { 'data-native-cli-output': true, style: { whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' } }, state.text || '尚无终端输出'),
  )
}
