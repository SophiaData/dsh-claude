/** A read-only subscription to one already-owned native terminal.
 * The normal panel controller is reused only for list/stream parsing and
 * replay offsets. Its launch/input/resize/close operations are never exposed
 * to either the UI or the transport adapter passed to it. */
import { nativePanelState } from './panel-core.js'

export function nativeObserverState({ transport, row }) {
  if (!transport || typeof transport.list !== 'function' || typeof transport.stream !== 'function') {
    throw new TypeError('只读观察缺少清单或输出流能力')
  }
  if (!row || typeof row.sessionId !== 'string' || !row.sessionId
    || typeof row.terminalId !== 'string' || !row.terminalId || row.id !== row.terminalId) {
    throw new TypeError('只读观察需要已归属的原始终端标识')
  }
  const readOnlyTransport = {
    list: async request => {
      const rows = await transport.list(request)
      return Array.isArray(rows)
        ? rows.filter(candidate => candidate?.sessionId === row.sessionId && candidate?.id === row.terminalId)
        : rows
    },
    stream: (request, onItem, onFailure) => transport.stream(request, onItem, onFailure),
  }
  const source = nativePanelState({ transport: readOnlyTransport, sessionId: row.sessionId })
  let disposed = false
  return Object.freeze({
    getSnapshot: () => source.getSnapshot(),
    subscribe: listener => disposed ? () => {} : source.subscribe(listener),
    readOutput: (epoch, offset) => disposed ? undefined : source.readOutput(epoch, offset),
    refresh: () => disposed ? Promise.resolve() : source.refresh(),
    dispose() {
      if (disposed) return
      disposed = true
      source.dispose()
    },
  })
}
