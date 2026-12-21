/** Explicit wire manifest for NativeTerminalService. Not a compiler artifact;
 *  CI must typecheck both manifest and Host with the real Gateway/Cordis. */
// The Host derives SRC JSON descriptors, whereas the real ClientRemote requires
// strict codecs. Parse only the declared, JSON-safe frontend shapes here. This
// is not a substitute for the server's ownership/auth checks, nor a claim that
// the npm packages have generated this boundary. Keep both sides in one release.
import { z } from 'zod'
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info'

const id = z.string().min(1).max(128)
const sessionId = z.string().min(1).max(256)
const text = z.string().max(1048576)
const col = z.number().int().min(2).max(1000)
const maxRow = z.number().int().min(1).max(500)
const preset = z.enum(['claude', 'codex', 'agy'])
const params = (shape) => {
  // Objects on the Host are SRC JSON. Close frontend inputs so a panic or
  // ambiguity is rejected before reaching an actual Host service.
  const schema = z.strictObject(shape)
  return {
    mode: 'strict',
    typeSymbol: `native-cli/${Object.keys(shape).join('-')}`,
    create: () => schema,
    jsonSchema: { type: 'object', additionalProperties: false,
      required: Object.keys(shape), properties: { ...shape } },
  }
}
const common = {
  package: '@sophiadata-ai/dsh-native-cli', mode: 'stream',
}
const methods = [
  ['list', { sessionId: sessionId.optional() }],
  ['launch', { sessionId, preset, cols: col, rows: col }],
  ['input', { sessionId, id, text }],
  ['resize', { sessionId, id, cols: col, rows: maxRow }],
  ['stream', { sessionId, id }],
  ['close', { sessionId, id }],
]

/** Build the declaration consumed by the real remote.$mount. Inputs at the
 *  service return boundary are re-read by the UI; an opaque failure is an
 *  error, not a pretend closed process. */
export function nativeClientContribution(create = z) {
  // Use the official remote-info builder so its strict input wrapper is not
  // assembled independently. The generated-style schema factories are part
  // of this same package's contract; runtime validation must prove they accept
  // every response at the real Gateway, and the Host/Client type checks must
  // agree before installation. Do not mix this with the SRC-only manifest shape.
  // The inner RPC value is read after the result wrapper's codec. This
  // codec is currently permissive, not a generated, complete result decoder.
  // Production use requires verifying every result kind in CI and tightening
  // this schema; do not present the contract as typechecked or deployed.
  const spec = { package: common.package, methods: Object.fromEntries(methods.map(([method, shape]) => {
    const request = params(shape)
    return [`nativeTerminals/${method}`, {
      service: 'nativeTerminals', ...(method === 'stream' ? { mode: 'stream' } : {}),
      invocation: { kind: 'direct' },
      // NativeTerminalService receives one `request` object. Named wire fields
      // would call it with several positional arguments instead.
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: request, strictCodec: request }],
      // Return decoding still needs a real generated contract (not unknown schema).
      result: { mode: 'strict', typeSymbol: 'native-cli/result', create: () => z.unknown() },
    }]
  })) }
  return createTypertRemoteInfo(spec, create)
}

/** Must be composed with an authenticated Client Connection. */
export function nativeDesktopTransport(remote) {
  if (!['list', 'launch', 'input', 'resize', 'close', 'stream'].every(method => typeof remote?.[method] === 'function')) {
    throw new Error('真实终端 Remote 未挂载，不能启动或操作终端')
  }
}

/** RemoteInfo-style service methods return RemoteResult for each unary RPC.
 *  A streaming method returns an async-iterable handle rather than a result.
 *  This UI adapter has its own callbacks and makes no such envelope assertion. */
export function nativePanelTransport(remote) {
  nativeDesktopTransport(remote)
  const unary = async (method, request) => {
    const result = await remote[method](request)
    if (typeof result?.ok !== 'boolean') throw new Error('终端RPC结果无效')
    if (!result.ok) throw new Error(result.error?.message ?? '终端RPC失败')
    return result.value
  }
  return {
    list: request => unary('list', request),
    launch: request => unary('launch', request),
    input: request => unary('input', request),
    close: request => unary('close', request),
    stream(request, onItem, onFailure) {
      const abort = new AbortController()
      let stream
      try { stream = remote.stream(request) } catch (error) {
        onFailure(error)
        return () => {}
      }
      if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
        onFailure(new Error('终端流不可消费'))
        stream?.dispose?.()
        return () => {}
      }
      let iterator
      try { iterator = stream[Symbol.asyncIterator]() } catch (error) {
        onFailure(error)
        return () => {}
      }
      if (!iterator || typeof iterator.next !== 'function') {
        onFailure(new Error('终端流没有可消费的迭代器'))
        return () => {}
      }
      let released = false
      let releasing
      // Consume the iterator we opened, and close that same iterator. The
      // generated ClientStreamHandle has no handle-level return(): its
      // iterator.return() (not await dispose(): void) owns teardown.
      const release = () => {
        if (released) return releasing
        released = true
        try {
          let result
          if (typeof iterator.return === 'function') result = iterator.return()
          else if (typeof stream.return === 'function') result = stream.return()
          else if (typeof stream.dispose === 'function') result = stream.dispose()
          releasing = Promise.resolve(result).then(() => undefined)
        } catch (error) {
          releasing = Promise.reject(error)
        }
        return releasing
      }
      void (async () => {
        let exhausted = false
        try {
          for (;;) {
            const next = await iterator.next()
            if (abort.signal.aborted) break
            if (next.done) { exhausted = true; released = true; break }
            onItem(next.value)
            if (abort.signal.aborted) break
          }
        } catch (error) { if (!abort.signal.aborted) onFailure(error) } finally {
          if (!exhausted) {
            try { await release() } catch (error) {
              if (!abort.signal.aborted) onFailure(error)
            }
          }
          if (exhausted && !abort.signal.aborted) onFailure(new Error('终端流已结束，未能确认退出或回收'))
        }
      })()
      return () => {
        abort.abort()
        try {
          release()?.catch(() => {})
        } catch {
          // The caller is already cancelled; do not turn teardown into a
          // healthy exit or an unhandled asynchronous rejection.
        }
      }
    },
  }
}

// In-memory staging carrier: `createWebConnectionRpc(fetchImpl)` validates the
// real Connection envelope. It is not a product credential or auth bypass.
export function loopbackRpc(endpoint, fetchImpl) {
  const base = new URL(endpoint)
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1') throw new Error('仅允许本机HTTP测试预览')
  return remote
}
