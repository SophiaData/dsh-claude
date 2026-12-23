/** Session-owned presentation for native CLIs. No user-facing session selector. */
import { nativePresetOfSession } from './native-preset.js'

export const NATIVE_MAIN_PANEL_ID = 'native-cli'

/** The Workspace's real main-view selection; never guess another session from list order. */
export function mainViewSessionId(sessions) {
  const ids = sessions?.ids
  if (!Array.isArray(ids)) return null
  return ids.find(id => (sessions?.byId?.[id]?.retainedBy?.mainView ?? 0) > 0) ?? null
}

const hasTerminal = (inventory, sessionId, preset) =>
  Array.isArray(inventory?.rows) && inventory.rows.some(row => row?.sessionId === sessionId && row?.preset === preset)

/**
 * Keep the central native terminal attached to its owning session's view.
 * Only this plugin's main panel and the Conversation can be switched here.
 * A CLI launched from the New Session choice stays visible for that exact
 * session until its Host terminal is gone; other panels are never displaced.
 */
export function createNativeCliVisibility({ sessions, inventory, layout, failures }) {
  if (typeof sessions?.list?.getSnapshot !== 'function' || typeof sessions.list.subscribe !== 'function'
    || typeof inventory?.getSnapshot !== 'function' || typeof inventory.subscribe !== 'function'
    || typeof inventory.refresh !== 'function' || typeof layout?.panelInfo?.getSnapshot !== 'function'
    || typeof layout.panelInfo.subscribe !== 'function' || typeof layout.selectPanel !== 'function') {
    throw new TypeError('原生 CLI 会话界面缺少公开的会话、终端清单或布局服务')
  }
  if (failures !== undefined && (typeof failures?.getSnapshot !== 'function' || typeof failures?.subscribe !== 'function')) {
    throw new TypeError('原生 CLI 失败状态缺少公开的读取或订阅接口')
  }
  // Optimistic ownership bridges the Host launch response and the next
  // successful inventory read. It never asserts ownership for another session.
  const pending = new Map()
  let disposed = false
  let reconciling = false
  let lastSessionId = mainViewSessionId(sessions.list.getSnapshot())

  const settledInventory = () => {
    const snapshot = inventory.getSnapshot()
    return snapshot.loaded === true && snapshot.loading !== true && !snapshot.error
  }

  const choosePanel = (panelId, message) => {
    reconciling = true
    try { layout.selectPanel(panelId) } catch (error) { console.error(message, error) } finally { reconciling = false }
  }

  const reconcile = () => {
    if (disposed || reconciling) return
    const sessionId = mainViewSessionId(sessions.list.getSnapshot())
    const switched = sessionId !== lastSessionId
    lastSessionId = sessionId
    const panel = layout.panelInfo.getSnapshot()?.activePanelId ?? null
    if (panel === NATIVE_MAIN_PANEL_ID && !sessionId) {
      choosePanel(null, '原生 CLI 未能返回会话界面')
      if (switched) refresh()
      return
    }
    if (!sessionId) return
    const preset = nativePresetOfSession(sessions.list.getSnapshot(), sessionId)
    const lastFailure = failures?.getSnapshot()
    const failure = lastFailure?.sessionId === sessionId ? lastFailure : null
    if (!preset) {
      pending.delete(sessionId)
      const failedRelease = failure?.preset === null
      if (panel === NATIVE_MAIN_PANEL_ID && !failedRelease) choosePanel(null, '原生 CLI 未能返回会话界面')
      else if (panel === null && failedRelease) choosePanel(NATIVE_MAIN_PANEL_ID, '原生 CLI 未能返回会话界面')
      if (switched) refresh()
      return
    }
    if (pending.has(sessionId) && pending.get(sessionId)?.preset !== preset) pending.delete(sessionId)
    const snapshot = inventory.getSnapshot()
    const ownsCli = hasTerminal(snapshot, sessionId, preset) || pending.get(sessionId)?.preset === preset
    const failedTransition = failure?.preset === preset
    // On a real session switch, stale or failing inventory cannot make the
    // previous session's native panel own the new (possibly plain) session.
    // The same-session initial mount waits for the first successful read so a
    // live terminal is not hidden just because that read has not settled yet.
    if (panel === NATIVE_MAIN_PANEL_ID && !ownsCli && !failedTransition) {
      if (switched || settledInventory()) choosePanel(null, '原生 CLI 未能返回会话界面')
    } else if (panel === null && (ownsCli || failedTransition)) {
      choosePanel(NATIVE_MAIN_PANEL_ID, '原生 CLI 未能打开此会话的终端')
    }
    // A terminal may have been launched from another DSH view. Refresh the
    // public Host inventory on a real session switch so stale rows cannot hide
    // that session's own terminal or keep an unrelated one visible.
    if (switched) refresh()
  }

  const onChange = () => {
    if (disposed) return
    const snapshot = inventory.getSnapshot()
    if (settledInventory()) {
      for (const [sessionId, promise] of pending) {
        if (snapshot.revision > promise.revision) pending.delete(sessionId)
      }
    }
    reconcile()
  }
  const offInventory = inventory.subscribe(onChange)
  const offSessions = sessions.list.subscribe(reconcile)
  const offLayout = layout.panelInfo.subscribe(reconcile)
  const offFailures = failures?.subscribe(reconcile) ?? (() => {})

  const refresh = () => {
    if (disposed) return
    try {
      void Promise.resolve(inventory.refresh()).catch(() => {})
    } catch { /* a failed read leaves ownership unchanged; the view can still use its own stream */ }
  }

  const admit = sessionId => {
    if (disposed || typeof sessionId !== 'string' || !sessionId) return false
    const snapshot = inventory.getSnapshot()
    const preset = nativePresetOfSession(sessions.list.getSnapshot(), sessionId)
    if (!preset) return false
    if (!hasTerminal(snapshot, sessionId, preset)) pending.set(sessionId, { revision: snapshot.revision, preset })
    reconcile()
    refresh()
    return mainViewSessionId(sessions.list.getSnapshot()) === sessionId
      && layout.panelInfo.getSnapshot()?.activePanelId === NATIVE_MAIN_PANEL_ID
  }

  refresh()
  reconcile()
  return {
    admit,
    reconcile,
    dispose() {
      if (disposed) return
      disposed = true
      pending.clear()
      offLayout()
      offSessions()
      offInventory()
      offFailures()
    },
  }
}
