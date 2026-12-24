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

/**
 * Optional, explicit raw-key mode. Return the text to write to the PTY for a
 * browser KeyboardEvent, or null when the browser should keep the key. This
 * only maps keys; the native TUI still decides what each sequence means.
 * Alt/Meta shortcuts, IME composition and unknown keys are never swallowed.
 */
export function terminalKeyData(event) {
  if (!event || event.isComposing || event.keyCode === 229) return null
  if (typeof event.key !== 'string' || !event.key) return null
  if (event.altKey || event.metaKey) return null
  const { key } = event
  if (event.ctrlKey) {
    if (key === 'Enter') return '\n'
    if (key === ' ' || key === 'Spacebar' || key === '@') return '\x00'
    if (key.toLowerCase().length === 1) {
      const lower = key.toLowerCase()
      if (lower >= 'a' && lower <= 'z') return String.fromCharCode(lower.charCodeAt(0) - 96)
      if (lower === '[') return '\x1b'
      if (lower === '\\') return '\x1c'
      if (lower === ']') return '\x1d'
      if (lower === '^') return '\x1e'
      if (lower === '_') return '\x1f'
    }
    return null
  }
  if (key === 'Tab' && event.shiftKey) return '\x1b[Z'
  const named = {
    Enter: '\r', Tab: '\t', Backspace: '\x7f', Escape: '\x1b',
    ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
    Home: '\x1b[H', End: '\x1b[F', Insert: '\x1b[2~', Delete: '\x1b[3~',
    PageUp: '\x1b[5~', PageDown: '\x1b[6~',
    F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
    F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~',
    F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
  }
  if (Object.hasOwn(named, key)) return named[key]
  // Accept a printable key, including a non-BMP character as one input
  // event. Named/non-printable values (Process, Dead, Unidentified, …) have
  // more than one code point and are deliberately left to the browser.
  if (Array.from(key).length === 1) return key
  return null
}

/** The documented keyboard exit from raw mode. It is never sent to the TUI. */
export function isRawModeExitShortcut(event) {
  return Boolean(event) && !event.isComposing && event.keyCode !== 229
    && event.ctrlKey === true && event.shiftKey === true
    && !event.altKey && !event.metaKey && event.key === 'Backspace'
}

/**
 * Clipboard shortcuts for the native terminal. Ctrl+C and Ctrl+V stay with
 * the CLI; copy/paste uses the terminal-style shifted combinations (or the
 * platform Command/Insert equivalents). Only an explicit keydown is acted on.
 */
export function terminalClipboardShortcut(event) {
  if (!event || event.isComposing || event.keyCode === 229
    || typeof event.key !== 'string' || !event.key || event.altKey) return null
  const key = event.key.toLowerCase()
  if (event.metaKey) {
    if (event.ctrlKey || event.shiftKey) return null
    if (key === 'c') return 'copy'
    if (key === 'v') return 'paste'
    return null
  }
  if (event.ctrlKey) {
    if (event.shiftKey && key === 'c') return 'copy'
    if (event.shiftKey && key === 'v') return 'paste'
    if (!event.shiftKey && event.key === 'Insert') return 'copy'
    return null
  }
  if (event.shiftKey && event.key === 'Insert') return 'paste'
  return null
}

/** Ctrl+Shift+F (or Command+F on macOS) opens local search in the terminal. */
export function terminalFindShortcut(event) {
  if (!event || event.isComposing || event.keyCode === 229 || event.altKey
    || typeof event.key !== 'string' || event.key.toLowerCase() !== 'f') return false
  return (event.ctrlKey === true && event.shiftKey === true && !event.metaKey)
    || (event.metaKey === true && !event.ctrlKey && !event.shiftKey)
}

function outputParser(value, expectedId) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('非法原生终端流数据')
  if (typeof expectedId !== 'string' || value.id !== expectedId) throw new Error('终端流事件不属于当前终端')
  const allowed = {
    ready: ['type', 'id', 'snapshotBytes'], chunk: ['type', 'id', 'b64'],
    exit: ['type', 'id', 'exitCode'], closed: ['type', 'id', 'exitCode'],
    unconfirmed: ['type', 'id', 'message'],
  }[value.type]
  if (!allowed || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('原生终端流数据包含未知字段')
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
    case 'closed':
      if (value.exitCode !== null && !Number.isInteger(value.exitCode)) throw new Error('非法关闭回执')
      return { type: value.type, exitCode: value.exitCode }
    case 'unconfirmed':
      if (typeof value.message !== 'string' || !value.message || value.message.length > 2048) throw new Error('非法终端状态提示')
      return { type: value.type, message: value.message }
    default: throw new Error('未知终端流数据')
  }
}
function closeReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'exitCode') || Object.keys(value).some(key => key !== 'exitCode')) throw new Error('关闭回执无效')
  if (value.exitCode !== null && !Number.isInteger(value.exitCode)) throw new Error('关闭回执退出码无效')
  return { exitCode: value.exitCode }
}

export function nativePanelState({ transport, sessionId }) {
  let active
  let stopOutput
  let disposed = false
  let decoder = new TextDecoder()
  // The readable snapshot stays bounded for old consumers. The renderer has
  // its own replay window and cumulative UTF-16 offsets, so reaching the
  // snapshot bound does not turn each new character into a full replay.
  const renderReplayLimit = 1048576
  let renderReplay = ''
  let renderBase = 0
  let renderEnd = 0
  const resetRenderReplay = () => { renderReplay = ''; renderBase = 0; renderEnd = 0 }
  const appendRenderReplay = (decoded) => {
    if (!decoded) return
    renderEnd += decoded.length
    renderReplay = (renderReplay + decoded).slice(-renderReplayLimit)
    renderBase = renderEnd - renderReplay.length
  }
  let clearing = false
  let clearPending = false
  let launchPending = false
  let operation = 0
  let inputQueue = Promise.resolve()
  let inputEpoch = 0
  let inputPending = false
  let resizeQueue = Promise.resolve()
  let resizeEpoch = 0
  let resizePending = false
  let afterDispose
  let finishAfterDispose
  const snapshot = { phase: 'idle', preset: null, text: '', renderEpoch: 0, outputRevision: 0, exitCode: null, error: null, snapshotBytes: 0, inputPaused: false, inputError: null, cols: null, rows: null, resizeError: null }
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
    snapshot.error = error instanceof Error ? error.message : String(error)
    publish()
  }
  const resetInputQueue = () => {
    inputEpoch++
    inputQueue = Promise.resolve()
    inputPending = false
  }
  const clearInputFailure = () => {
    snapshot.inputPaused = false
    snapshot.inputError = null
  }
  const resetResizeQueue = () => {
    resizeEpoch++
    resizeQueue = Promise.resolve()
    resizePending = false
  }
  const stopObservation = () => {
    const stop = stopOutput
    stopOutput = undefined
    stop?.()
  }
  const call = async (op, payload) => {
    if (disposed) throw new Error('面板已卸载')
    if (!sessionId) throw new Error('尚未打开项目会话')
    const result = await transport[op]({ sessionId, ...payload })
    return result
  }
  const reconcileFromHost = async (allowSameRunning, op, expectedInputEpoch) => {
    const rows = await call('list', {})
    if (disposed || clearing || !active || op !== operation
      || (expectedInputEpoch !== undefined && expectedInputEpoch !== inputEpoch)) return { stale: true, active: Boolean(active) }
    if (!Array.isArray(rows)) throw new Error('终端列表响应无效')
    const row = rows.find(candidate => candidate?.sessionId === sessionId)
    if (row && (typeof row.id !== 'string' || !row.id)) throw new Error('终端列表响应无效')
    if (!row) {
      // A peer may have finished verification after our stream observed exit.
      // The Host is authoritative that this view no longer owns an old id.
      stopObservation()
      active = undefined
      snapshot.phase = 'idle'; snapshot.preset = null; snapshot.exitCode = null; snapshot.error = null
      snapshot.text = ''; snapshot.snapshotBytes = 0; decoder = new TextDecoder()
      snapshot.renderEpoch++
      resetRenderReplay()
      snapshot.outputRevision++
      resetInputQueue()
      clearInputFailure()
      resetResizeQueue()
      snapshot.cols = null; snapshot.rows = null; snapshot.resizeError = null
      publish()
      return { stale: false, active: false }
    }
    if (row.id !== active.id || (allowSameRunning && row.status === 'running')) {
      // Adopt the live Host record. Never close a different/new id here.
      attach(row)
      return { stale: false, active: Boolean(active) }
    }
    // Keep the original row object: the existing stream closures compare by
    // identity to decide whether they still own this observation. Replacing
    // it would silence a healthy stream even though the Host id is the same.
    if (snapshot.phase !== 'failed') {
      if (row.status === 'exited') {
        snapshot.phase = 'exited'
        snapshot.exitCode = Number.isInteger(row.exitCode) ? row.exitCode : null
        resetInputQueue()
        clearInputFailure()
        resetResizeQueue()
        snapshot.resizeError = null
        publish()
      } else if (row.status === 'cleaning') { snapshot.phase = 'cleaning'; resetInputQueue(); clearInputFailure(); resetResizeQueue(); snapshot.resizeError = null; publish() }
    }
    return { stale: false, active: Boolean(active) }
  }
  const attach = (row, preserveError = false) => {
    stopObservation()
    resetInputQueue()
    clearInputFailure()
    resetResizeQueue()
    snapshot.resizeError = null
    snapshot.cols = Number.isInteger(row.cols) ? row.cols : null
    snapshot.rows = Number.isInteger(row.rows) ? row.rows : null
    snapshot.preset = typeof row.preset === 'string' ? row.preset : null
    active = row
    if (!preserveError) snapshot.error = null
    snapshot.text = ''
    snapshot.renderEpoch++
    resetRenderReplay()
    snapshot.outputRevision++
    snapshot.exitCode = null
    snapshot.snapshotBytes = 0
    decoder = new TextDecoder()
    if (row.status === 'running') snapshot.phase = 'unknown'
    else if (row.status === 'exited') {
      snapshot.phase = 'exited'
      snapshot.exitCode = Number.isInteger(row.exitCode) ? row.exitCode : null
    } else if (row.status === 'cleaning') snapshot.phase = 'cleaning'
    else snapshot.phase = 'unknown'
    publish()
    if (row.status !== 'running' || disposed || clearing) return
    let opened = false
    let terminal = false
    let protocolFailed = false
    let cancelled = false
    let stop = () => {}
    const invalidFrame = (error) => {
      if (cancelled || disposed || clearing || active !== row) return false
      protocolFailed = true
      cancelled = true
      stop?.()
      snapshot.phase = 'unknown'
      resetInputQueue()
      clearInputFailure()
      resetResizeQueue()
      snapshot.resizeError = null
      fail(error)
      return false
    }
    const onItem = (item) => {
      if (cancelled || disposed || clearing || active !== row || protocolFailed || terminal) return false
      let payload
      try {
        // The SDK unwraps transport frames. Some carriers may preserve one
        // envelope; either way the terminal payload itself is always checked.
        const typed = item?.type === 'item' && typeof item.streamId === 'string' && item.value && typeof item.value === 'object'
          ? item.value : item
        payload = outputParser(typed, row.id)
      } catch (error) { return invalidFrame(error) }
      try {
        if (payload.type === 'ready') {
          if (opened) return invalidFrame(new Error('终端流重复发送就绪快照'))
          opened = true
          snapshot.snapshotBytes = payload.snapshotBytes
          snapshot.phase = 'running'
        } else if (!opened) {
          return invalidFrame(new Error('终端流尚未就绪，不能接收数据或退出'))
        } else if (payload.type === 'chunk') {
          const decoded = decoder.decode(Uint8Array.from(atob(payload.b64), c => c.charCodeAt(0)), { stream: true })
          snapshot.text = (snapshot.text + decoded).slice(-262144)
          appendRenderReplay(decoded)
          snapshot.outputRevision++
        } else if (payload.type === 'exit') {
          const decoded = decoder.decode()
          snapshot.text += decoded
          appendRenderReplay(decoded)
          snapshot.outputRevision++
          snapshot.phase = 'exited'
          snapshot.exitCode = payload.exitCode
          resetInputQueue()
          clearInputFailure()
          resetResizeQueue()
          snapshot.resizeError = null
          terminal = true
        } else if (payload.type === 'closed') {
          const decoded = decoder.decode()
          snapshot.text += decoded
          appendRenderReplay(decoded)
          snapshot.outputRevision++
          snapshot.phase = payload.exitCode === null ? 'closed' : 'exited'
          snapshot.exitCode = payload.exitCode
          terminal = true
          active = undefined
          resetInputQueue()
          clearInputFailure()
          resetResizeQueue()
          snapshot.resizeError = null
        } else if (payload.type === 'unconfirmed') {
          const decoded = decoder.decode()
          snapshot.text += decoded
          appendRenderReplay(decoded)
          snapshot.outputRevision++
          snapshot.phase = 'unknown'
          snapshot.error = payload.message
          terminal = true
          resetInputQueue()
          clearInputFailure()
          resetResizeQueue()
          snapshot.resizeError = null
        } else return false
      } catch (error) { return invalidFrame(new Error('原生终端返回了无效输出块', { cause: error })) }
      publish()
      return terminal
    }
    try {
      stop = transport.stream({ sessionId, id: row.id }, onItem, (error) => {
        if (cancelled || disposed || clearing || active !== row) return
        if (snapshot.phase !== 'exited' && snapshot.phase !== 'closed') snapshot.phase = 'unknown'
        resetInputQueue()
        clearInputFailure()
        resetResizeQueue()
        snapshot.resizeError = null
        fail(error)
      })
      if (protocolFailed) {
        cancelled = true
        stop?.()
      } else if (!opened && !terminal && !cancelled && !disposed && active === row) {
        snapshot.phase = 'unknown'
        publish()
      }
    } catch (error) {
      invalidFrame(error)
      cancelled = true
    }
    stopOutput = () => {
      if (cancelled) return
      cancelled = true
      stop?.()
    }
  }
  return {
    getSnapshot: () => publishedSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Pull renderer input from this attachment's replay window, not from
     *  snapshot.text (which other consumers may still bound at 262144 chars).
     *  A null offset starts a fresh emulator; an offset behind the retained
     *  window is an explicit gap, never permission to splice a tail into it. */
    readOutput(epoch, offset) {
      if (!Number.isInteger(epoch) || epoch !== snapshot.renderEpoch) {
        return { epoch: snapshot.renderEpoch, reset: true, offset: renderBase, end: renderEnd, text: renderReplay, truncated: renderBase > 0 }
      }
      const requested = offset === null || !Number.isInteger(offset) || offset < renderBase || offset > renderEnd ? renderBase : offset
      const gap = offset !== null && requested !== offset
      return {
        epoch: snapshot.renderEpoch, reset: offset === null || gap, offset: requested, end: renderEnd,
        text: renderReplay.slice(requested - renderBase), truncated: gap || (offset === null && renderBase > 0),
      }
    },
    async refresh() {
      const op = operation
      try {
        if (disposed || active || snapshot.phase === 'starting' || launchPending) return
        const result = await call('list', {})
        if (op !== operation || disposed || active || snapshot.phase === 'starting' || launchPending) return
        if (!Array.isArray(result)) throw new Error('终端列表响应无效')
        const row = result.find(row => row?.sessionId === sessionId)
        if (!row) {
          // A failed refresh cannot start selection; allow another explicit
          // refresh when the user reopens the side tab or retries.
          snapshot.phase = 'idle'; publish(); return
        }
        if (typeof row.id !== 'string' || !row.id) throw new Error('终端列表响应无效')
        // Binding only established by Host after a real launch, not by any
        // client-controlled terminal id.
        attach(row)
      } catch (e) { if (op === operation && !disposed) fail(e) }
    },
    async launch(preset) {
      if (disposed || launchPending) return
      if (active && ['running', 'starting', 'clearing'].includes(snapshot.phase)) return
      launchPending = true
      const op = ++operation
      resetInputQueue()
      clearInputFailure()
      resetResizeQueue()
      snapshot.resizeError = null
      try {
        if (!presets.some(p => p.id === preset)) throw new Error('请选择 Claude / Codex / Agy')
        if (active) {
          // A peer may have closed this terminal after our own exit event, so
          // our stream is gone. Reconcile before deciding to launch or attach;
          // adopting a newer id is never permission to close or replace it.
          const reconciled = await reconcileFromHost(true, op)
          if (reconciled.stale || disposed) return
          if (reconciled.active) return
        }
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
            const closed = closeReceipt(await transport.close({ sessionId, id: row.id }))
            snapshot.exitCode = closed.exitCode
            snapshot.preset = null
            snapshot.phase = closed.exitCode === null ? 'closed' : closed.exitCode === 0 ? 'idle' : 'exited'
            snapshot.text = ''
            snapshot.renderEpoch++
            resetRenderReplay()
            snapshot.outputRevision++
            publish()
          } catch (error) {
            snapshot.phase = 'failed'
            fail(error)
          }
          return
        }
        // A fresh snapshot is not proof that output is being observed. Keep
        // input disabled until this exact terminal's stream delivers ready.
        attach(row)
      } catch (e) {
        // A newer action owns the panel now. Its state must not be overwritten
        // by this attempt's late rejection (including a stale list timeout).
        if (op !== operation || disposed) return
        snapshot.phase = 'failed'; fail(e)
        if (!disposed) {
          try {
            const rows = await transport.list({ sessionId })
            if (op !== operation || disposed) return
            const row = Array.isArray(rows) ? rows.find(candidate => candidate?.sessionId === sessionId && typeof candidate?.id === 'string' && candidate.id.length > 0) : undefined
            if (!disposed && !active && row) {
              // Only a fresh Host list response makes the failed attempt
              // addressable to this view; the launch error alone is not proof.
              attach(row, true)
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
      if (disposed || !active || snapshot.phase !== 'running' || snapshot.inputPaused) return
      if (typeof text !== 'string') throw new Error('终端输入必须是文本')
      if (clearPending) throw new Error('等待终端回收确认期间不能发送输入')
      const target = active
      const op = operation
      const epoch = inputEpoch
      // Key events are separate RPCs. Keep them in browser order, while a new
      // operation starts a fresh queue so a stalled old write cannot block a
      // replacement terminal. Old queued writes become inert when they run.
      const pump = async () => {
        if (disposed || epoch !== inputEpoch || op !== operation || active !== target || clearPending || snapshot.inputPaused || snapshot.phase !== 'running') return
        try { await call('input', { id: target.id, text }) } catch (e) {
          // An old send must not paint an error over a closed, replaced, or
          // unconfirmed newer terminal state.
          if (!disposed && epoch === inputEpoch && op === operation && active === target && snapshot.phase === 'running') {
            // Do not deliver later queued keys after an earlier write failed.
            // Input stays paused until an explicit Host check clears it; new
            // operations already get a fresh queue/epoch.
            resetInputQueue()
            snapshot.inputPaused = true
            snapshot.inputError = e instanceof Error ? e.message : String(e)
            publish()
          }
        }
      }
      let current
      if (inputPending) current = inputQueue.then(pump)
      else { inputPending = true; current = pump() }
      inputQueue = current
      const settled = () => { if (inputQueue === current) inputPending = false }
      void current.then(settled, settled)
      return current
    },
    async resumeInput() {
      if (disposed || !active || snapshot.phase !== 'running' || !snapshot.inputPaused) return false
      const target = active
      const op = operation
      const epoch = inputEpoch
      try {
        const reconciled = await reconcileFromHost(false, op, epoch)
        if (reconciled.stale || disposed || op !== operation || epoch !== inputEpoch || snapshot.phase !== 'running'
          || !active || active.id !== target.id || !snapshot.inputPaused) return false
        // The Host still reports this exact id as running. Only now clear the
        // write failure and allow fresh input; queued pre-failure keys stay dead.
        resetInputQueue()
        clearInputFailure()
        publish()
        return true
      } catch (e) {
        if (!disposed && op === operation && epoch === inputEpoch && active === target && snapshot.phase === 'running' && snapshot.inputPaused) {
          snapshot.inputPaused = true
          snapshot.inputError = `无法确认终端可继续输入：${e instanceof Error ? e.message : String(e)}`
          publish()
        }
        return false
      }
    },
    async resize(cols, rows) {
      if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 1000 || rows < 1 || rows > 500) {
        throw new Error('终端尺寸无效')
      }
      if (disposed || !active || snapshot.phase !== 'running') return false
      const target = active
      const op = operation
      const epoch = resizeEpoch
      // Resize requests are ordered too: a slower earlier RPC must not land
      // after a newer size. Successful replies only confirm the local snapshot.
      const pump = async () => {
        if (disposed || epoch !== resizeEpoch || op !== operation || active !== target || snapshot.phase !== 'running') return false
        try {
          await call('resize', { id: target.id, cols, rows })
          if (!disposed && epoch === resizeEpoch && op === operation && active === target && snapshot.phase === 'running') {
            snapshot.cols = cols
            snapshot.rows = rows
            snapshot.resizeError = null
            publish()
            return true
          }
        } catch (e) {
          if (!disposed && epoch === resizeEpoch && op === operation && active === target && snapshot.phase === 'running') {
            resetResizeQueue()
            snapshot.resizeError = e instanceof Error ? e.message : String(e)
            publish()
          }
        }
        return false
      }
      let current
      if (resizePending) current = resizeQueue.then(pump)
      else { resizePending = true; current = pump() }
      resizeQueue = current
      const settled = () => { if (resizeQueue === current) resizePending = false }
      void current.then(settled, settled)
      return current
    },
    async close() {
      // A recorded old close can still have a Host-owned process if native
      // teardown was not confirmed; offer an explicit close again rather than
      // granting input or starting a second process for the same Session.
      if (!active || clearing || disposed || snapshot.phase === 'starting') return
      const op = ++operation
      resetInputQueue()
      clearInputFailure()
      resetResizeQueue()
      snapshot.resizeError = null
      try {
        // Detach the old observation while the Host handles the request.
        // Its output is not evidence that a pending close was confirmed.
        clearing = true; clearPending = true
        stopObservation()
        snapshot.phase = 'clearing'; snapshot.error = null; snapshot.exitCode = null; publish()
        const result = closeReceipt(await call('close', { id: active.id }))
        clearing = false; clearPending = false
        active = undefined
        snapshot.exitCode = result.exitCode
        snapshot.preset = null
        snapshot.phase = result.exitCode === null ? 'closed' : result.exitCode === 0 ? 'idle' : 'exited'
        snapshot.text = ''
        snapshot.renderEpoch++
        resetRenderReplay()
        snapshot.outputRevision++
        decoder = new TextDecoder()
        resetInputQueue()
        clearInputFailure()
        resetResizeQueue()
        snapshot.resizeError = null
        publish()
      } catch (e) {
        clearing = false; clearPending = false
        snapshot.phase = 'failed'; fail(e)
        if (!disposed && active) {
          try { await reconcileFromHost(false, op) } catch {
            // No list receipt: keep the old active id and the original failure.
          }
        }
      }
    },
    dispose() {
      if (disposed) return afterDispose ?? Promise.resolve()
      disposed = true
      stopObservation()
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
