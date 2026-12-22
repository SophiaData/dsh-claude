/** Explicit input control for one already-listed owner/session terminal.
 * Displays and writes through a private parser only via list/stream/input.
 * It never adopts a replacement terminal ID or exposes launch/resize/close. */
import { nativePanelState } from './panel-core.js'

export function nativeInputControlState({ transport, row }) {
  if (!transport || ['list', 'stream', 'input'].some(method => typeof transport[method] !== 'function')) {
    throw new TypeError('接管输入缺少清单、输出流或输入能力')
  }
  if (!row || typeof row.sessionId !== 'string' || !row.sessionId
    || typeof row.terminalId !== 'string' || !row.terminalId || row.id !== row.terminalId) {
    throw new TypeError('接管输入需要已归属的原始终端标识')
  }
  const pinnedTransport = {
    list: async request => {
      const rows = await transport.list(request)
      return Array.isArray(rows)
        ? rows.filter(candidate => candidate?.sessionId === row.sessionId && candidate?.id === row.terminalId)
        : rows
    },
    stream: (request, onItem, onFailure) => transport.stream(request, onItem, onFailure),
    input: (request, ...rest) => transport.input(request, ...rest),
  }
  const source = nativePanelState({ transport: pinnedTransport, sessionId: row.sessionId })
  let disposed = false
  return Object.freeze({
    getSnapshot: () => source.getSnapshot(),
    subscribe: listener => disposed ? () => {} : source.subscribe(listener),
    readOutput: (epoch, offset) => disposed ? undefined : source.readOutput(epoch, offset),
    refresh: () => disposed ? Promise.resolve() : source.refresh(),
    input: text => disposed ? Promise.resolve() : source.input(text),
    resumeInput: () => disposed ? Promise.resolve(false) : source.resumeInput(),
    dispose() {
      if (disposed) return
      disposed = true
      source.dispose()
    },
  })
}
