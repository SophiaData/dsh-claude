/** Bridge from DSH's official Session preset to this session's native CLI. */
import { presets } from './panel-core.js'
import { mainViewSessionId } from './session-cli-mode.js'
import { createNativeCliForSession } from './new-session-cli.js'

const nativeIds = new Set(presets.map(item => item.id))
const liveRow = row => row && row.status !== 'exited' && row.status !== 'cleaning'

/** Read the official projection first; older hosts may expose the summary field. */
export function nativePresetOfSession(sessions, sessionId) {
  const row = sessions?.byId?.[sessionId]
  const id = row?.projectionValues?.agentPreset ?? row?.agentPreset
  return typeof id === 'string' && nativeIds.has(id) ? id : null
}

/**
 * Start a native CLI only after the active, still-blank official Session records
 * one of the native presets. The plugin contributes no picker of its own.
 * A successful launch stays owned by that Session; terminal exits do not loop.
 */
export function createNativePresetDriver({ sessions, inventory, createNative, revealNative, onError = console.error }) {
  if (typeof sessions?.list?.getSnapshot !== 'function' || typeof sessions.list.subscribe !== 'function'
    || typeof inventory?.getSnapshot !== 'function' || typeof inventory.subscribe !== 'function'
    || typeof createNative !== 'function' || typeof revealNative !== 'function') {
    throw new TypeError('原生 CLI 预设缺少公开的会话、终端或控制接口')
  }
  const attempts = new Map()
  let disposed = false

  const reconcile = () => {
    if (disposed) return
    const snapshot = sessions.list.getSnapshot()
    const sessionId = mainViewSessionId(snapshot)
    if (!sessionId) return
    const preset = nativePresetOfSession(snapshot, sessionId)
    const row = snapshot?.byId?.[sessionId]
    if (!preset || row?.blank !== true) {
      // A real preset change back to the same provider is a new explicit choice.
      // In-flight work keeps its record token and cannot overwrite this reset.
      if (attempts.get(sessionId)?.status !== 'launching') attempts.delete(sessionId)
      return
    }
    if ((inventory.getSnapshot()?.rows ?? []).some(entry => entry.sessionId === sessionId && liveRow(entry))) return
    const previous = attempts.get(sessionId)
    if (previous?.preset === preset) return
    const record = { preset, status: 'launching' }
    attempts.set(sessionId, record)
    const stillChosen = () => !disposed
      && mainViewSessionId(sessions.list.getSnapshot()) === sessionId
      && nativePresetOfSession(sessions.list.getSnapshot(), sessionId) === preset

    void Promise.resolve().then(() => createNativeCliForSession({
      createNative,
      revealNative: id => stillChosen() && revealNative(id),
    }, sessionId, preset)).then(result => {
      if (disposed || attempts.get(sessionId) !== record) return
      if (!result?.ok) {
        record.status = 'failed'
        onError('原生 CLI 未能由此会话的预设启动', result?.error)
        return
      }
      record.status = 'launched'
    }, error => {
      if (disposed || attempts.get(sessionId) !== record) return
      record.status = 'failed'
      onError('原生 CLI 未能由此会话的预设启动', error)
    })
  }

  const offSessions = sessions.list.subscribe(reconcile)
  const offInventory = inventory.subscribe(reconcile)
  reconcile()
  return {
    reconcile,
    dispose() {
      if (disposed) return
      disposed = true
      offSessions()
      offInventory()
      attempts.clear()
    },
  }
}
