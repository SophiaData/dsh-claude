/** Drive a real, Session-owned native CLI from DSH's official preset projection. */
import { mainViewSessionId } from './session-cli-mode.js'
import { nativePresetOfSession } from './native-preset.js'

export { nativePresetOfSession } from './native-preset.js'

const messageOf = error => error instanceof Error ? error.message : String(error)
const acceptedPhases = new Set(['running', 'starting', 'unknown'])
const presentablePhases = new Set([...acceptedPhases, 'exited', 'closed'])

/** Small observable for a failed transition that still needs user attention. */
export function createNativePresetFailures() {
  const entries = new Map()
  const listeners = new Set()
  const emit = () => { for (const listener of [...listeners]) listener() }
  return {
    getSnapshot: sessionId => entries.get(sessionId) ?? null,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    report(failure) {
      const next = { sessionId: failure.sessionId, preset: failure.preset ?? null,
        message: String(failure.message), detail: String(failure.detail ?? '') }
      const previous = entries.get(next.sessionId)
      if (previous && previous.preset === next.preset
        && previous.message === next.message && previous.detail === next.detail) return
      entries.set(next.sessionId, next)
      emit()
    },
    clear(sessionId) {
      if (sessionId === undefined) {
        if (entries.size === 0) return
        entries.clear()
      } else {
        if (!entries.delete(sessionId)) return
      }
      emit()
    },
  }
}

/**
 * All operations for the current mainView are serialized. Changing the official
 * preset or leaving the Session while a launch is in flight never launches a
 * second PTY against the same source. A completed launch that is no longer
 * wanted is explicitly closed and its Host release confirmed before continuing.
 */
export function createNativePresetDriver({ sessions, inventory, createNative, revealNative, onError = console.error,
  failures = createNativePresetFailures() }) {
  if (typeof sessions?.list?.getSnapshot !== 'function' || typeof sessions.list.subscribe !== 'function'
    || typeof inventory?.getSnapshot !== 'function' || typeof inventory.subscribe !== 'function'
    || typeof inventory.refresh !== 'function'
    || typeof createNative !== 'function' || typeof revealNative !== 'function') {
    throw new TypeError('原生 CLI 预设缺少公开的会话、终端或控制接口')
  }
  const attempts = new Map()
  let disposed = false
  let busy = false
  let again = false
  let chain = Promise.resolve()
  let actionView
  const fail = (sessionId, preset, message, detail) => {
    if (!disposed && stillCurrent(sessionId, preset)) failures.report({ sessionId, preset, message, detail })
  }

  const current = () => {
    const snapshot = sessions.list.getSnapshot()
    const sessionId = mainViewSessionId(snapshot)
    if (!sessionId) return null
    const row = snapshot?.byId?.[sessionId]
    return { sessionId, preset: nativePresetOfSession(snapshot, sessionId), canLaunch: row?.blank === true }
  }
  const stillCurrent = (sessionId, preset) => {
    if (disposed) return false
    const target = current()
    return target?.sessionId === sessionId && target.preset === preset
  }
  const stillWanted = (sessionId, preset) => stillCurrent(sessionId, preset) && current()?.canLaunch === true
  const refreshInventory = async () => {
    try { await inventory.refresh() } catch { /* the action's own confirmed state is authoritative */ }
  }

  const closeAndConfirm = async view => {
    await view.close()
    let state = view.getSnapshot()
    if (state?.error) return { ok: false, error: state.error }
    if (state?.preset === null) return { ok: true }
    // close() cannot act when a stream already retired its local active row.
    // Ask Host again and accept only a confirmed id-less terminal snapshot.
    await view.refresh()
    state = view.getSnapshot()
    if (state?.error) return { ok: false, error: state.error }
    return state?.preset === null ? { ok: true } : { ok: false, error: '宿主尚未确认旧终端已释放' }
  }

  const step = async () => {
    if (disposed) return
    const target = current()
    if (!target?.sessionId) return
    const { sessionId, preset } = target
    if (attempts.get(sessionId)?.preset === preset && attempts.get(sessionId)?.status === 'failed') return
    let view
    try {
      view = createNative(sessionId)
      actionView = view
      await view.refresh()
      if (disposed) return
      if (!stillCurrent(sessionId, preset)) { again = true; return }
      // A native preset on an already non-blank Session may still own a live
      // terminal for presentation, but this driver must not start another one
      // and must not spin refreshing that stable state.
      if (preset !== null && !stillWanted(sessionId, preset)) return
      let state = view.getSnapshot()
      const observed = typeof state?.preset === 'string' ? state.preset : null
      const previous = attempts.get(sessionId)

      if (observed !== null) {
        if (preset !== null && observed === preset) {
          if (state?.error || !presentablePhases.has(state?.phase)) {
            attempts.set(sessionId, { preset, status: 'failed' })
            const detail = state?.error || `终端处于不可预览状态 (${String(state?.phase)})`
            onError('原生 CLI 未能由此会话的预设进入可交互状态', detail)
            fail(sessionId, preset, '原生 CLI 未能由此会话的预设进入可交互状态', detail)
            return
          }
          // Host has the selected real preset. A terminal that exited under
          // that same still-selected preset stays visible; it is never looped.
          const alreadyPresented = previous?.preset === preset && previous.status === 'launched'
          attempts.set(sessionId, { preset, status: 'launched' })
          failures.clear(sessionId)
          if (!alreadyPresented && stillCurrent(sessionId, preset)) revealNative(sessionId)
          return
        }
        // Selecting a different preset (or a non-native one) explicitly ends
        // the attachment. Confirm release before any new process is launched.
        if (previous?.preset === preset && previous.status === 'failed') return
        const closed = await closeAndConfirm(view)
        if (!closed.ok) {
          attempts.set(sessionId, { preset, status: 'failed' })
          if (stillWanted(sessionId, preset) || (!disposed && preset === null)) {
            onError('原生 CLI 未能确认旧终端回收', closed.error)
            fail(sessionId, preset, '原生 CLI 未能确认旧终端回收', closed.error)
          }
          return
        }
        attempts.delete(sessionId)
        failures.clear(sessionId)
        await refreshInventory()
        if (!disposed) again = true
        return
      }

      if (preset === null) {
        attempts.delete(sessionId)
        failures.clear(sessionId)
        return
      }
      if (previous?.preset === preset) return
      const record = { preset, status: 'launching' }
      attempts.set(sessionId, record)
      await view.launch(preset)
      state = view.getSnapshot()
      if (disposed) return // lease disposal has already requested Host cleanup of an in-flight launch
      if (!stillCurrent(sessionId, preset)) {
        let cleanupError = null
        if (state?.preset !== null) {
          const closed = await closeAndConfirm(view)
          cleanupError = closed.ok ? null : closed.error
        }
        if (attempts.get(sessionId) === record) attempts.delete(sessionId)
        await refreshInventory()
        if (cleanupError) onError('放弃启动后旧终端回收未确认', cleanupError)
        if (!disposed) again = true
        return
      }
      if (state?.error || state?.preset !== preset || !acceptedPhases.has(state?.phase)) {
        record.status = 'failed'
        onError('原生 CLI 未能由此会话的预设启动', state?.error || '终端未以所选预设进入可交互状态')
        fail(sessionId, preset, '原生 CLI 未能由此会话的预设启动', state?.error || '终端未以所选预设进入可交互状态')
        return
      }
      record.status = 'launched'
      revealNative(sessionId)
      failures.clear(sessionId)
    } catch (error) {
      const releasing = preset === null && attempts.has(sessionId)
      const relevant = !disposed && stillCurrent(sessionId, preset) && (stillWanted(sessionId, preset) || releasing)
      if (relevant) {
        attempts.set(sessionId, { preset, status: 'failed' })
        onError('原生 CLI 未能由此会话的预设同步', messageOf(error))
        failures.report({ sessionId, preset, message: '原生 CLI 未能由此会话的预设同步', detail: messageOf(error) })
      }
    } finally {
      if (actionView === view) actionView = undefined
      try { view?.dispose() } catch { /* Host owns the process; this lease is detached */ }
    }
  }

  const run = async () => {
    while (!disposed && again) {
      again = false
      await step()
    }
  }
  const reconcile = () => {
    if (disposed) return chain
    again = true
    if (busy) return chain
    busy = true
    chain = run().finally(() => {
      busy = false
      if (again && !disposed) void reconcile()
    })
    return chain
  }

  const offSessions = sessions.list.subscribe(reconcile)
  const offInventory = inventory.subscribe(reconcile)
  void reconcile()
  return {
    reconcile,
    failures,
    retry() {
      if (disposed) return chain
      const target = current()
      if (!target?.sessionId) return chain
      const failed = failures.getSnapshot(target.sessionId)
      if (!failed || failed.preset !== target.preset || !stillCurrent(target.sessionId, target.preset)) return chain
      if (target.preset !== null && !stillWanted(target.sessionId, target.preset)) return chain
      attempts.delete(target.sessionId)
      return reconcile()
    },
    dispose() {
      if (disposed) return
      disposed = true
      offSessions()
      offInventory()
      attempts.clear()
      failures.clear()
      // If a launch RPC is still in flight, releasing the lease tells the real
      // state controller to close the Host's newly created terminal on reply.
      try { actionView?.dispose() } catch { /* the pending launch owns its cleanup */ }
    },
  }
}
