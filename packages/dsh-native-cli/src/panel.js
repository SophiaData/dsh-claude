/** Native CLI dock. Plain React/createElement so it can be mounted by the existing Web runtime. */
import React from 'react'
import { presets } from './panel-core.js'

const h = React.createElement

/** Mounting the panel is opt-in; it never runs a CLI on conversation open.
 *  `useNative` is a client composition dependency, not a model-chat command. */
export function NativeCliDock({ sessionId, useNative, createNative, parentView, initialOpen = false }) {
  const [open, setOpen] = React.useState(initialOpen)
  const [view, setView] = React.useState(null)
  const [draft, setDraft] = React.useState('')
  // Rerender when the shared snapshot updates. The injected selector also
  // survives client host remounts without leaking a second native terminal.
  const state = view && useNative ? useNative(view) : null
  React.useEffect(() => {
    if (!createNative || parentView || !useNative || !open || !sessionId) return
    const panel = createNative(sessionId)
    const unsubscribe = panel.subscribe(() => setView(panel))
    setView(panel)
    void panel.refresh()
    return () => {
      unsubscribe()
      setView(current => current === panel ? null : current)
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
      h('input', {
        'aria-label': '发送到原生 CLI', placeholder: '直接输入终端按键或命令',
        value: draft, onChange: e => setDraft(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') { void view?.input(e.ctrlKey ? draft + '\n' : draft + '\r'); setDraft('') } },
      }),
      h('button', { type: 'button', disabled: !view, onClick: () => { void view?.close() } }, '关闭终端进程'),
      h(NativeOutput, { state }),
    ),
  )
}

/** An independent right-side tab, not the existing shell terminal or Chat.
 *  Native Tabs are opened explicitly by the user through the real UI service.
 *  Node-only build output may re-export this with a real React runtime.
 */
export const NATIVE_PAGE_ID = 'native-cli.terminal'
export function NativeTerminalTab({ sessionId, useNative, createNative }) {
  // Only React/Vite exposes window.document. The real browser resolves this
  // dependency through the product's client module graph, not a node global.
  const view = React.useMemo(() => createNative ? createNative(sessionId) : null, [sessionId, createNative])
  React.useEffect(() => {
    if (!view) return
    void view.refresh()
    return () => view.dispose()
  }, [view])
  const output = view && useNative ? useNative(view) : null
  return h('div', { 'data-native-cli-page': true, style: { padding: 12 } },
    !output && h('p', { role: 'status' }, '正在连接终端面板'),
    output && h('div', null,
      h('p', { role: 'status' }, output.error ?? ({ idle: '未启动', starting: '正在启动', clearing: '正在等待宿主确认进程回收', running: '原生终端运行中', exited: `CLI 已退出：${output.exitCode ?? '未知'}`, failed: '操作未完成或失败，确认后方可重新操作' }[output.phase] ?? output.phase)),
      h('pre', { 'data-native-cli-output': true, style: { whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' } }, output.text || '尚无终端输出'),
    ),
    h(NativeCliDock, { sessionId, useNative, parentView: view, initialOpen: true }),
  )
}

function NativeOutput({ state }) {
  if (!state) return null
  return h('div', null,
    h('p', { role: 'status' }, state.error ?? ({ idle: '未启动', starting: '正在启动', clearing: '正在等待宿主确认进程回收', running: '原生终端运行中', exited: `CLI 已退出：${state.exitCode ?? '未知'}`, failed: '操作未完成或失败，确认后方可重新操作' }[state.phase] ?? state.phase)),
    h('pre', { 'data-native-cli-output': true, style: { whiteSpace: 'pre-wrap', maxHeight: '40vh', overflow: 'auto' } }, state.text || '尚无终端输出'),
  )
}
