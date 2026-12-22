/** Main-canvas workspace: official global `main` panel, not the sidebar terminal mock. */
import React from 'react'
import { NativeCliDock } from './panel.js'
import { mainWorkspaceCss } from './main-workspace-style.js'

const h = React.createElement
export const NATIVE_MAIN_PANEL_ID = 'native-cli'

let installed = false
function installMainWorkspaceStyle() {
  if (installed || typeof document === 'undefined') return
  if (!document.getElementById('dsh-native-cli-main-style')) {
    const style = document.createElement('style')
    style.id = 'dsh-native-cli-main-style'
    style.textContent = mainWorkspaceCss
    document.head.appendChild(style)
  }
  installed = true
}

/** The sidebar owns navigation, label, selection and icon sizing. */
export function NativeMainWorkspaceIcon({ size = 16 }) {
  const edge = Number.isFinite(size) ? size : 16
  return h('svg', { width: edge, height: edge, viewBox: '0 0 20 20', fill: 'none', 'aria-hidden': true },
    h('rect', { x: 2.25, y: 3.25, width: 15.5, height: 13.5, rx: 3.4, stroke: 'currentColor', strokeWidth: 1.45 }),
    h('path', { d: 'M5.8 7.7l3 2.4-3 2.4', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    h('path', { d: 'M10.4 12.6h3.6', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round' }))
}

/**
 * Global main panels are root-scoped, so the host supplies no sessionId prop.
 * Bind to the Workspace's main-view session from the public session list;
 * the dropdown can override it without changing the host's conversation.
 * Only the bound session is refreshed and launched here; changing the binding
 * attaches its owner lease without touching any other session's terminal.
 */
export function NativeMainWorkspace({ useSessions, createNative }) {
  React.useEffect(() => { installMainWorkspaceStyle() }, [])
  const sessions = useSessions(snapshot => snapshot)
  const ids = Array.isArray(sessions?.ids) ? sessions.ids : []
  const [chosen, setChosen] = React.useState(null)
  React.useEffect(() => {
    if (chosen !== null && !ids.includes(chosen)) setChosen(null)
  }, [chosen, ids])
  // The Workspace controller holds mainView on the selected Session even while
  // a global panel owns the central column (its shortcuts and session tree use
  // the same public marker). Prefer that real selection over list order.
  const current = ids.find(id => (sessions?.byId?.[id]?.retainedBy?.mainView ?? 0) > 0) ?? null
  const sessionId = chosen !== null && ids.includes(chosen) ? chosen : current ?? ids[0] ?? null
  const label = id => sessions?.byId?.[id]?.displayTitle || sessions?.byId?.[id]?.title || '未命名会话'
  return h('main', { className: 'dsh-nm', 'data-native-cli-main': true, 'aria-label': '原生 CLI 工作区' },
    h('header', { className: 'dsh-nm-header' },
      h('div', { className: 'dsh-nm-brand' },
        h('span', { className: 'dsh-nm-logo', 'aria-hidden': true }, '>_'),
        h('div', null,
          h('div', { className: 'dsh-nm-eyebrow' }, 'LOCAL CLI WORKSPACE'),
          h('h1', { className: 'dsh-nm-title' }, '原生 CLI 工作区'),
          h('p', { className: 'dsh-nm-sub' }, '在主画布中直接运行与操作原生编码代理'))),
      h('div', { className: 'dsh-nm-meta' },
        ids.length > 0 && h('label', { className: 'dsh-nm-session' },
          h('span', null, '关联会话'),
          h('select', { value: sessionId ?? '', 'aria-label': '选择终端关联的会话', onChange: event => setChosen(event.target.value) },
            ids.map(id => h('option', { key: id, value: id }, label(id))))),
        h('span', { className: 'dsh-nm-badge' }, '本机原生 PTY'))),
    h('div', { className: 'dsh-nm-stage' },
      sessionId
        ? h(NativeCliDock, { key: sessionId, sessionId, createNative, initialOpen: true })
        : h('div', { className: 'dsh-nm-empty', role: 'status' },
          h('strong', null, '先打开一个项目会话'),
          h('p', null, '原生终端需要关联到一个真实会话。请在左侧新建或打开会话，然后回到「原生 CLI」启动终端。'))),
    h('footer', { className: 'dsh-nm-foot' },
      h('span', { className: 'nm-hints' }, h('kbd', null, 'Enter'), ' 发送 · ', h('kbd', null, 'Ctrl+Enter'), ' 换行 · ', h('kbd', null, 'Ctrl+Shift+Backspace'), ' 退出直传'),
      h('span', null, '输入仅发送到所选会话的原生终端 · 进程由宿主管理')))
}
