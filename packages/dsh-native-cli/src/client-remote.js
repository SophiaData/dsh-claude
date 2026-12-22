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
const exitCode = z.number().int().nullable()
const status = z.enum(['running', 'exited', 'cleaning'])
const terminalFields = { id, preset, cwd: z.string(), cols: z.number().int().min(1), rows: z.number().int().min(1),
  pid: z.number().int().nonnegative(), status, exitCode, startedAt: z.string() }
const rowResult = z.strictObject({ ...terminalFields, terminalId: id.optional(), sessionId: sessionId.optional() })
const launchResult = z.strictObject({ sessionId,
  terminal: z.strictObject({ ...terminalFields, terminalId: id, sessionId }) })
const closeResult = z.strictObject({ exitCode })
const streamItem = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready'), id, snapshotBytes: z.number().int().nonnegative() }),
  z.strictObject({ type: z.literal('chunk'), id, b64: z.string() }),
  z.strictObject({ type: z.literal('exit'), id, exitCode }),
  z.strictObject({ type: z.literal('closed'), id, exitCode }),
  z.strictObject({ type: z.literal('unconfirmed'), id, message: z.string().min(1).max(2048) }),
])
const resultSchemas = {
  list: z.array(rowResult), launch: launchResult, input: z.undefined(),
  resize: z.undefined(), close: closeResult, stream: streamItem,
}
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
  // The inner RPC value is read after the result wrapper's codec. Decode every
  // successful return and stream item; the Gateway validates requests itself.
  const spec = { package: common.package, methods: Object.fromEntries(methods.map(([method, shape]) => {
    const request = params(shape)
    const result = resultSchemas[method]
    if (!result) throw new Error(`native-cli: missing result schema for ${method}`)
    return [`nativeTerminals/${method}`, {
      service: 'nativeTerminals', ...(method === 'stream' ? { mode: 'stream' } : {}),
      invocation: { kind: 'direct' },
      // NativeTerminalService receives one `request` object. Named wire fields
      // would call it with several positional arguments instead.
      parameters: [{ name: 'request', wire: 'request', source: 'json', codec: request, strictCodec: request }],
      result: { mode: 'strict', typeSymbol: `native-cli/${method}-result`, create: () => result,
        decode: value => result.parse(value) },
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
    const parsed = resultSchemas[method]?.safeParse(result.value)
    if (!parsed?.success) throw new Error('终端RPC返回了无效结果')
    return parsed.data
  }
  return {
    list: request => unary('list', request),
    launch: request => unary('launch', request),
    input: request => unary('input', request),
    resize: request => unary('resize', request),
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
        let terminalSeen = false
        try {
          for (;;) {
            const next = await iterator.next()
            if (abort.signal.aborted) break
            if (next.done) { exhausted = true; released = true; break }
            terminalSeen = onItem(next.value) === true
            if (terminalSeen) break
            if (abort.signal.aborted) break
          }
        } catch (error) { if (!abort.signal.aborted) onFailure(error) } finally {
          if (!exhausted) {
            try { await release() } catch (error) {
              if (!abort.signal.aborted) onFailure(error)
            }
          }
          if (exhausted && !terminalSeen && !abort.signal.aborted) onFailure(new Error('终端流已结束，未能确认退出或回收'))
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
