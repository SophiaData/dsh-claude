/** Full-width terminal for the session that chose a CLI at creation. */
import React from 'react'
import { NativeCliDock } from './panel.js'
import { mainWorkspaceCss } from './main-workspace-style.js'
import { NATIVE_MAIN_PANEL_ID, mainViewSessionId } from './session-cli-mode.js'

const h = React.createElement
export { NATIVE_MAIN_PANEL_ID }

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

/**
 * The main slot is root-scoped, so bind presentation to the Workspace's real
 * main-view selection. There is no fallback to a list row and no session
 * selector here: only the plugin's visibility coordinator opens this panel
 * for a session that owns a native terminal, and the dock cannot launch one.
 */
export function NativeMainWorkspace({ useSessions, createNative, inventory, openRelatedSession, observeTerminal, controlTerminal }) {
  React.useEffect(() => { installMainWorkspaceStyle() }, [])
  const sessions = useSessions(snapshot => snapshot)
  // The Workspace keeps mainView on the selected Session even while a global
  // panel occupies the center. Never trust list order or retain another owner.
  const sessionId = mainViewSessionId(sessions)
  if (!sessionId) return null
  const title = sessions?.byId?.[sessionId]?.displayTitle || sessions?.byId?.[sessionId]?.title || '未命名会话'
  return h('main', { className: 'dsh-nm', 'data-native-cli-main': true, 'data-native-cli-session': sessionId, 'aria-label': `${title} · 原生 CLI` },
    h('header', { className: 'dsh-nm-header' },
      h('div', { className: 'dsh-nm-brand' },
        h('span', { className: 'dsh-nm-logo', 'aria-hidden': true }, '>_'),
        h('div', null,
          h('div', { className: 'dsh-nm-eyebrow' }, '当前会话 · 原生 CLI'),
          h('h1', { className: 'dsh-nm-title' }, title),
          h('p', { className: 'dsh-nm-sub' }, '终端属于这个会话，新建会话时选择 Claude、Codex 或 Agy'))),
      h('div', { className: 'dsh-nm-meta' },
        h('span', { className: 'dsh-nm-badge' }, '本机原生 PTY'))),
    h('div', { className: 'dsh-nm-stage' },
      h(NativeCliDock, {
        key: sessionId, sessionId, createNative, inventory, openRelatedSession, observeTerminal, controlTerminal,
        initialOpen: true, sessionOwned: true, allowLaunch: false, showInventory: false,
      })),
    h('footer', { className: 'dsh-nm-foot' },
      h('span', { className: 'nm-hints' }, h('kbd', null, 'Enter'), ' 发送 · ', h('kbd', null, 'Ctrl+Shift+Backspace'), ' 退出直传'),
      h('span', null, '输入仅发送到此会话的原生终端 · 进程由宿主管理')))
}
