/** Reveal DSH's own files page beside a native terminal; this owns no file tree, filesystem API or files. */
import { mainViewSessionId } from './session-cli-mode.js'
import { nativePresetOfSession } from './native-preset.js'

/**
 * Open the official `files` page at most once per native Session. User collapse is respected:
 * subsequent layout changes do not reopen it, and ordinary DSH controls/shortcuts remain authoritative.
 */
export function createNativeFilesSidebar({ sidebarRight, sessions, layout, isActive, onError = console.error }) {
  const offered = new Set()
  let disposed = false
  if (typeof sidebarRight?.openTab !== 'function'
    || typeof sidebarRight.mounted?.getSnapshot !== 'function' || typeof sidebarRight.mounted?.subscribe !== 'function'
    || typeof sessions?.list?.getSnapshot !== 'function' || typeof sessions.list.subscribe !== 'function'
    || typeof layout?.panelInfo?.getSnapshot !== 'function' || typeof layout.panelInfo.subscribe !== 'function'
    || typeof isActive !== 'function') {
    throw new TypeError('原生终端文件侧边栏缺少 DSH 公开的右侧栏、会话或文件栏入口')
  }

  const attempt = () => {
    if (disposed || !isActive()) return
    // DSH renders its right Sidebar only on the Conversation main entry.
    if ((layout.panelInfo.getSnapshot()?.activePanelId ?? null) !== null) return
    const snapshot = sessions.list.getSnapshot()
    const sessionId = mainViewSessionId(snapshot)
    if (!sessionId || nativePresetOfSession(snapshot, sessionId) === null) return
    if (sidebarRight.mounted.getSnapshot() !== sessionId) return
    if (offered.has(sessionId)) return
    offered.add(sessionId)
    try { sidebarRight.openTab('files') } catch (error) { onError('原生终端未能打开 DSH 官方文件侧边栏', error) }
  }
  const offMounted = sidebarRight.mounted.subscribe(attempt)
  const offPanel = layout.panelInfo.subscribe(attempt)
  const offSessions = sessions.list.subscribe(attempt)
  attempt()
  return {
    attempt,
    dispose() {
      if (disposed) return
      disposed = true
      offMounted()
      offPanel()
      offSessions()
      offered.clear()
    },
  }
}
