/** Unadorned native TUI occupying the content area of the session whose preset selected it. */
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
 * No heading, preset picker, footer, or launch controls: those are DSH's own
 * Conversation chrome and official preset control. This slot only displays the
 * real terminal owned by the Workspace's current session.
 */
export function NativeMainWorkspace({ useSessions, createNative, inventory }) {
  React.useEffect(() => { installMainWorkspaceStyle() }, [])
  const sessions = useSessions(snapshot => snapshot)
  // The Workspace keeps mainView on the selected Session even while a global
  // panel occupies the center. Never trust list order or retain another owner.
  const sessionId = mainViewSessionId(sessions)
  if (!sessionId) return null
  const title = sessions?.byId?.[sessionId]?.displayTitle || sessions?.byId?.[sessionId]?.title || '未命名会话'
  return h('main', { className: 'dsh-nm', 'data-native-cli-main': true, 'data-native-cli-session': sessionId, 'aria-label': `${title} · 原生 CLI` },
    h(NativeCliDock, {
      key: sessionId, sessionId, createNative, inventory,
      initialOpen: true, sessionOwned: true, allowLaunch: false, showInventory: false, nativeSurface: true,
    }))
}
