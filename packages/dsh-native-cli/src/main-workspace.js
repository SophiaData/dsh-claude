/** Unadorned native TUI occupying the content area of the session whose preset selected it. */
import React from 'react'
import { NativeCliDock } from './panel.js'
import { mainWorkspaceCss } from './main-workspace-style.js'
import { NATIVE_MAIN_PANEL_ID, mainViewSessionId } from './session-cli-mode.js'
import { nativePresetOfSession } from './native-preset.js'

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
 * No heading, preset picker, footer, or launch controls: those are DSH's own
 * Conversation chrome and official preset control. This slot only displays the
 * real terminal owned by the Workspace's current session.
 */
export function NativeMainWorkspace({ useSessions, createNative, inventory, failures, retryTransition }) {
  React.useEffect(() => { installMainWorkspaceStyle() }, [])
  const sessions = useSessions(snapshot => snapshot)
  // The Workspace keeps mainView on the selected Session even while a global
  // panel occupies the center. Never trust list order or retain another owner.
  const sessionId = mainViewSessionId(sessions)
  const failure = React.useSyncExternalStore(
    listener => failures ? failures.subscribe(listener) : () => {},
    () => {
      const current = failures?.getSnapshot(sessionId)
      return current && current.preset === nativePresetOfSession(sessions, sessionId) ? current : null
    },
  )
  if (!sessionId) return null
  const title = sessions?.byId?.[sessionId]?.displayTitle || sessions?.byId?.[sessionId]?.title || '未命名会话'
  return h('main', { className: 'dsh-nm', 'data-native-cli-main': true, 'data-native-cli-session': sessionId,
    'aria-label': failure ? `${title} · 原生终端预览需要处理` : `${title} · 原生 CLI` },
    failure
      ? h('section', { role: 'alert', className: 'dsh-native-cli-transition-error', 'data-native-cli-transition-error': true },
        h('strong', null, failure.message),
        failure.detail && h('p', null, failure.detail),
        h('p', null, '所选预设尚未完成接管。未确认回收的旧终端不会被新进程覆盖。'),
        h('button', { type: 'button', 'data-native-cli-retry-transition': true, onClick: () => retryTransition?.() }, '重试'))
      : h(NativeCliDock, {
      key: sessionId, sessionId, createNative, inventory,
      initialOpen: true, sessionOwned: true, allowLaunch: false, showInventory: false, nativeSurface: true,
    }))
}
