/** Client-side operation view. This module contains no process-spawning API. */
// Kept separate from React so a CI build can test the UI wiring without loading
// node-pty. This is not a transport: the real connection owns authorization
// and request lifetime. Nothing here turns a disconnect into an exit fact.
export const presets = Object.freeze([
  { id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }, { id: 'agy', name: 'Agy' },
])

/** Read-only encoder for a browser's native screen buffer. This does not
 *  execute escape sequences or claim semantic terminal state. Host owns PTY. */
export function decodeTerminalText(base64) {
  if (typeof base64 !== 'string') throw new TypeError('终端输出不是有效文本')
  return new TextDecoder().decode(Uint8Array.from(atob(base64), c => c.charCodeAt(0)))
}

function outputParser(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('非法原生终端流数据')
  switch (value.type) {
    case 'ready':
      if (!Number.isInteger(value.snapshotBytes) || value.snapshotBytes < 0) throw new Error('非法快照字节数')
      return { type: value.type, snapshotBytes: value.snapshotBytes }
    case 'chunk':
      if (typeof value.b64 !== 'string') throw new Error('非法输出块')
      return { type: value.type, b64: value.b64 }
    case 'exit':
      if (value.exitCode !== null && !Number.isInteger(value.exitCode)) throw new Error('非法退出码')
      return { type: value.type, exitCode: value.exitCode }
    default: throw new Error('未知终端流数据')
  }
}

export function nativePanelState({ transport, sessionId }) {
  let active
  let stopOutput
  let disposed = false
  let issue
  const decoder = new TextDecoder()
  let clearing = false
  let clearPending = false
  let launchPending = false
  let afterDispose
  let finishAfterDispose
  const snapshot = { phase: 'idle', text: '', exitCode: null, error: null, snapshotBytes: 0 }
  const listeners = new Set()
  let publishedSnapshot = snapshot
  const publish = () => {
    // React's useSyncExternalStore compares snapshot identity. Mutating the
    // same object would notify subscribers but leave the real Web panel on
    // its initial render forever. Keep one stable object per published state.
    publishedSnapshot = { ...snapshot }
    for (const listener of listeners) listener()
  }
  const fail = (error) => {
    issue = error instanceof Error ? error.message : String(error)
    snapshot.error = issue
    publish()
  }
  const call = async (op, payload) => {
    if (disposed) throw new Error('面板已卸载')
    if (!sessionId) throw new Error('尚未打开项目会话')
    const result = await transport[op]({ sessionId, ...payload })
    return result
  }
  return {
    getSnapshot: () => publishedSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async refresh() {
      try {
        if (disposed || active || snapshot.phase === 'starting') return
        const result = await call('list', {})
        if (disposed || active || snapshot.phase === 'starting') return
        if (!Array.isArray(result)) throw new Error('终端列表响应无效')
        const row = result.find(row => row?.sessionId === sessionId)
        if (!row) {
          // A failed refresh cannot start selection; allow another explicit
          // refresh when the user reopens the side tab or retries.
          snapshot.phase = 'idle'; publish(); return
        }
        if (snapshot.phase === 'starting') {
          // A background refresh raced with a new explicit launch. The Host
          // list is not a launch response and cannot advance a UI phase.
          return
        }
        // Binding only established by Host after a real launch, not by any
        // client-controlled terminal id.
        active = row
        snapshot.phase = ['running', 'exited', 'cleaning', 'failed'].includes(row.status) ? row.status : 'unknown'
        publish()
      } catch (e) { fail(e) }
    },
    async launch(preset) {
      if (disposed || active || launchPending) return
      launchPending = true
      try {
        if (!presets.some(p => p.id === preset)) throw new Error('请选择 Claude / Codex / Agy')
        snapshot.phase = 'starting'; snapshot.error = null; publish()
        const result = await call('launch', { preset, cols: 100, rows: 28 })
        const row = result?.terminal
        if (!row?.id || result.sessionId !== sessionId) throw new Error('启动响应无效或不属于当前会话')
        if (disposed) {
          // The request already reached the Host. Cleanup cannot use call():
          // that helper correctly rejects every new operation after unmount.
          // Keep the attempt observable until the Host's close result arrives.
          snapshot.phase = 'clearing'; snapshot.error = null; publish()
          try {
            const closed = await transport.close({ sessionId, id: row.id })
            snapshot.phase = closed?.exitCode === null ? 'unknown' : 'idle'
            snapshot.text = ''
            publish()
          } catch (error) {
            snapshot.phase = 'failed'
            fail(error)
          }
          return
        }
        active = row
        let first = true
        stopOutput = transport.stream({ sessionId, id: row.id }, (item) => {
          // A Host stream can end after its client detaches from a terminal:
          // stream end is NOT proof of process exit. Do not rerender detached
          // items into the local cleared snapshot. Server may prefix each
          // item with one `id`; raw entries are only accepted for this stream.
          const typed = item?.type === 'item' && item.streamId ? item.value : item
          const payload = typed?.id === row.id ? typed : outputParser(typed)
          if (disposed || clearing) return
          if (payload.type === 'ready' && first && !clearing) {
            // A fresh ready is the opening gap. Do not claim process health
            // when the Host has already confirmed that the process exited.
            if (snapshot.phase === 'exited') return
            first = false
            snapshot.snapshotBytes = payload.snapshotBytes
            snapshot.phase = 'running'
          } else if (payload.type === 'chunk' && typeof payload.b64 === 'string' && !clearing) {
            try { snapshot.text = (snapshot.text + decoder.decode(Uint8Array.from(atob(payload.b64), c => c.charCodeAt(0)), { stream: true })).slice(-262144) } catch {
              snapshot.phase = 'unknown'
              fail(new Error('原生终端返回了无效输出块')); stopOutput?.(); return
            }
            if (snapshot.phase !== 'exited') snapshot.phase = 'running'
          } else if (payload.type === 'exit' && !clearing) {
            snapshot.text += decoder.decode()
            snapshot.phase = 'exited'; snapshot.exitCode = payload.exitCode
          } else return
          publish()
        }, (error) => {
          if (!disposed && !clearing) {
            if (snapshot.phase !== 'exited') snapshot.phase = 'unknown'
            fail(error)
          }
        })
        if (!disposed && !clearing && snapshot.phase !== 'exited') snapshot.phase = 'unknown'
        publish()
      } catch (e) {
        snapshot.phase = 'failed'; fail(e)
        if (!disposed) {
          try {
            const rows = await transport.list({ sessionId })
            const row = Array.isArray(rows) ? rows.find(candidate => candidate?.sessionId === sessionId && typeof candidate?.id === 'string' && candidate.id.length > 0) : undefined
            if (!disposed && !active && row) {
              // Only a fresh Host list response makes the failed attempt
              // addressable to this view; the launch error alone is not proof.
              active = row
              snapshot.phase = ['running', 'exited', 'cleaning', 'failed'].includes(row.status) ? row.status : 'unknown'
              publish()
            }
          } catch {
            // Keep the original launch failure; no list receipt means the
            // view cannot claim or close a particular terminal.
          }
        }
      }
      finally {
        launchPending = false
        finishAfterDispose?.()
        finishAfterDispose = undefined
      }
    },
    async input(text) {
      if (disposed || !active || snapshot.phase !== 'running') return
      if (typeof text !== 'string') throw new Error('终端输入必须是文本')
      if (clearPending) throw new Error('等待终端回收确认期间不能发送输入')
      try { await call('input', { id: active.id, text }) } catch (e) { fail(e) }
    },
    async close() {
      // A recorded old close can still have a Host-owned process if native
      // teardown was not confirmed; offer an explicit close again rather than
      // granting input or starting a second process for the same Session.
      if (!active || clearing || disposed || snapshot.phase === 'starting') return
      try {
        // Detach the old observation while the Host handles the request.
        // Its output is not evidence that a pending close was confirmed.
        clearing = true; clearPending = true
        const stop = stopOutput; stopOutput = undefined
        stop?.()
        snapshot.phase = 'clearing'; snapshot.error = null; publish()
        const result = await call('close', { id: active.id })
        clearing = false; clearPending = false
        active = undefined
        snapshot.phase = result?.exitCode === null ? 'unknown' : 'idle'
        snapshot.text = ''
        publish()
      } catch (e) {
        clearing = false; clearPending = false
        snapshot.phase = 'failed'; fail(e)
      }
    },
    dispose() {
      if (disposed) return afterDispose ?? Promise.resolve()
      disposed = true
      const stop = stopOutput; stopOutput = undefined
      stop?.()
      listeners.clear()
      // Awaiting this only waits for a late launch's Host close attempt. It is
      // not proof that native teardown finished; inspect phase/error for that
      // attempt's outcome.
      if (launchPending) {
        afterDispose = new Promise(resolve => { finishAfterDispose = resolve })
        return afterDispose
      }
      return Promise.resolve()
    },
  }
}
