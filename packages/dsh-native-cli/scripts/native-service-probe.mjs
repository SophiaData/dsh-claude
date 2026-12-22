// CI-only service ownership probe. Real Cordis Service and Remote methods run
// through the candidate TypeScript loader; only agents and PTYs are synthetic.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Context, Service } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { NativeTerminalService } from '../src/terminal-service.ts'

class AgentDirectory extends Service {
  static inject = []
  constructor(ctx) {
    super(ctx, 'agents')
    this.store = new Map()
  }
  get(id) { return this.store.get(id) }
}

const request = { sessionId: 'session-a', preset: 'codex', cols: 80, rows: 24 }
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function harness(firstSubscriptionFails, terminateError, releaseHook) {
  const ptys = []
  let spawns = 0, terminations = 0, releaseCount = 0
  const resizes = []
  const backend = {
    spawn() {
      spawns++
      const emitter = new EventEmitter()
      const pty = Object.assign(emitter, {
        pid: 5000 + spawns, process: { pid: 5000 + spawns }, kill() {}, write() {},
        resize(cols, rows) { resizes.push([this.pid, cols, rows]) },
        onData(listener) {
          emitter.on('data', listener)
          return { dispose() { emitter.off('data', listener) } }
        },
        onExit(listener) {
          emitter.on('exit', listener)
          if (firstSubscriptionFails && spawns === 1) throw new Error('native exit subscription failed')
          return { dispose() { emitter.off('exit', listener) } }
        },
      })
      ptys.push(pty)
      return pty
    },
    async terminate() {
      terminations++
      if (terminateError) throw terminateError
    },
  }
  const root = new Context()
  await root.plugin(TypertRegistry)
  await root.plugin(AgentDirectory)
  await root.plugin(NativeTerminalService, {
    backend, releaseExited: async (...args) => { releaseCount++; if (releaseHook) await releaseHook(...args) },
    env: { PATH: process.env.PATH ?? '' }, codexPath: process.execPath, graceMs: 100,
  })
  const service = root.get('nativeTerminals')
  const appended = []
  const agent = {
    id: request.sessionId,
    session: { header: { cwd: process.cwd() }, append(type, data) { appended.push({ type, data }); return { seq: appended.length } } },
  }
  root.get('agents').store.set(agent.id, agent)
  return { root, service, appended, ptys, resizes, spawns: () => spawns, terminations: () => terminations, releases: () => releaseCount }
}

async function disposal(root) {
  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    await root.fiber.dispose()
  }
}

async function firstSubscriptionFailure() {
  const h = await harness(true)
  const shut = await disposal(h.root)
  try {
    const first = h.service.launch(request)
    const overlapping = h.service.launch(request).then(() => null, failed => failed)
    const error = await first.then(() => null, failed => failed)
    console.info('native service probe: first launch result', error?.name, error?.code, error?.message)
    assert.equal(error?.code, 'TERMINAL_CLEANUP_UNCONFIRMED', `unexpected launch result: ${error ? `${error.name}: ${error.message}` : 'resolved'}`)
    assert.equal((await overlapping)?.message, '该会话的终端正在启动，请等待当前请求结果')
    const failedId = error.terminalId
    assert.equal(typeof failedId, 'string')
    assert.deepEqual(h.appended, [])
    assert.equal(h.spawns(), 1)
    const rows = h.service.list({ sessionId: request.sessionId })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, failedId)
    assert.equal(rows[0].terminalId, failedId)
    assert.equal(rows[0].sessionId, request.sessionId)
    assert.equal(rows[0].status, 'cleaning')
    assert.throws(() => h.service.input({ sessionId: request.sessionId, id: failedId, text: 'x' }), /终端正在清理/)
    await assert.rejects(h.service.launch(request), /已关联一个原生终端/)
    assert.equal(h.spawns(), 1)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id: failedId }), { exitCode: null })
    assert.equal(h.terminations(), 1)
    assert.deepEqual(h.service.list({ sessionId: request.sessionId }), [])
    assert.equal(h.releases(), 0)

    const second = await h.service.launch(request)
    assert.equal(second.terminal.sessionId, request.sessionId)
    assert.equal(second.terminal.status, 'running')
    assert.equal(h.spawns(), 2)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id: second.terminal.id }), { exitCode: null })
    assert.deepEqual(h.service.list({ sessionId: request.sessionId }), [])
    assert.deepEqual(h.appended, [])
    await shut()
    console.info('native service probe: failed create is addressable and close releases its owner')
  } finally { await shut().catch(() => {}) }
}

async function failedCloseRecovery() {
  let exited = false
  const h = await harness(true, new Error('termination not confirmed'), async () => {
    if (!exited) throw new Error('native exit not yet observed or cleanup not verified')
  })
  const shut = await disposal(h.root)
  try {
    const error = await h.service.launch(request).then(() => null, failed => failed)
    const id = error?.terminalId
    assert.equal(typeof id, 'string')
    await assert.rejects(h.service.close({ sessionId: request.sessionId, id }), error => error?.code === 'TERMINAL_CLEANUP_UNCONFIRMED')
    let rows = h.service.list({ sessionId: request.sessionId })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, id)
    assert.equal(rows[0].status, 'cleaning')
    await assert.rejects(h.service.close({ sessionId: request.sessionId, id }), error => error?.code === 'TERMINAL_CLEANUP_UNCONFIRMED')
    assert.equal(h.terminations(), 1)
    rows = h.service.list({ sessionId: request.sessionId })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'cleaning')
    h.ptys[0].emit('exit', { exitCode: 5 })
    exited = true
    await tick()
    rows = h.service.list({ sessionId: request.sessionId })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'exited')
    assert.equal(rows[0].exitCode, 5)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id }), { exitCode: 5 })
    assert.equal(h.releases(), 2)
    assert.deepEqual(h.service.list({ sessionId: request.sessionId }), [])
    assert.equal(h.spawns(), 1)
    await shut()
    console.info('native service probe: rejected close retains owner and native exit recovers through releaseExited')
  } finally { await shut().catch(() => {}) }
}

async function boundedSlowObservation() {
  const h = await harness(false)
  const shut = await disposal(h.root)
  try {
    const { terminal } = await h.service.launch(request)
    const stream = h.service.stream({ sessionId: request.sessionId, id: terminal.id })
    assert.equal((await stream.next()).value.type, 'ready')
    // The consumer is paused at the opening yield. A queued exit must not hide
    // dropped bytes or be mistaken for a healthy terminal completion.
    h.ptys[0].emit('data', Buffer.alloc(400000, 120))
    h.ptys[0].emit('exit', { exitCode: 0 })
    const next = await Promise.race([
      stream.next().then(value => ({ value }), error => ({ error })),
      delay(500).then(() => ({ timeout: true })),
    ])
    assert.equal(next.timeout, undefined, 'slow terminal stream did not report overflow after resuming')
    assert.match(String(next.error?.message), /积压超出上限/)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id: terminal.id }), { exitCode: 0 })
    assert.equal(h.terminations(), 0)
    await shut()
    console.info('native service probe: paused slow subscriber is bounded without fake EOF or a second kill')
  } finally { await shut().catch(() => {}) }
}

async function sharedCleanupFailure() {
  const h = await harness(false, new Error('termination not confirmed'))
  const shut = await disposal(h.root)
  try {
    const { terminal } = await h.service.launch(request)
    const a = h.service.stream({ sessionId: request.sessionId, id: terminal.id })
    const b = h.service.stream({ sessionId: request.sessionId, id: terminal.id })
    assert.equal((await a.next()).value.type, 'ready')
    assert.equal((await b.next()).value.type, 'ready')
    await assert.rejects(h.service.close({ sessionId: request.sessionId, id: terminal.id }), error => error?.code === 'TERMINAL_CLEANUP_UNCONFIRMED')
    const [aResult, bResult] = await Promise.all([a.next(), b.next()])
    for (const result of [aResult, bResult]) {
      assert.equal(result.done, false)
      assert.equal(result.value.type, 'unconfirmed')
      assert.equal(result.value.id, terminal.id)
      assert.match(result.value.message, /未能确认原生终端已回收/)
    }
    assert.equal((await a.next()).done, true)
    assert.equal((await b.next()).done, true)
    assert.throws(() => h.service.input({ sessionId: request.sessionId, id: terminal.id, text: 'x' }), /终端正在清理/)
    assert.equal(h.terminations(), 1)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id: terminal.id }), { exitCode: null })
    assert.equal(h.terminations(), 1)
    assert.equal(h.releases(), 1)
    assert.deepEqual(h.service.list({ sessionId: request.sessionId }), [])
    await shut()
    console.info('native service probe: shared cleanup failure ends both observers as unconfirmed and retry verifies only')
  } finally { await shut().catch(() => {}) }
}

async function resizeForwarding() {
  const h = await harness(false)
  const shut = await disposal(h.root)
  try {
    const { terminal } = await h.service.launch(request)
    h.service.resize({ sessionId: request.sessionId, id: terminal.id, cols: 111, rows: 37 })
    assert.deepEqual(h.resizes, [[terminal.pid, 111, 37]])
    assert.equal(h.service.list({ sessionId: request.sessionId })[0].cols, 111)
    assert.equal(h.service.list({ sessionId: request.sessionId })[0].rows, 37)
    assert.throws(() => h.service.resize({ sessionId: request.sessionId, id: terminal.id, cols: 1, rows: 37 }), /终端尺寸无效/)
    assert.equal(h.resizes.length, 1)
    assert.equal(h.terminations(), 0)
    assert.deepEqual(await h.service.close({ sessionId: request.sessionId, id: terminal.id }), { exitCode: null })
    assert.equal(h.terminations(), 1)
    await shut()
    console.info('native service probe: resize reaches only the owned running PTY and reports the acknowledged grid')
  } finally { await shut().catch(() => {}) }
}

async function inventoryOwnership() {
  const h = await harness(false)
  const shut = await disposal(h.root)
  try {
    const second = { ...request, sessionId: 'session-b' }
    h.root.get('agents').store.set(second.sessionId, {
      id: second.sessionId, session: { header: { cwd: process.cwd() } },
    })
    const a = (await h.service.launch(request)).terminal
    const b = (await h.service.launch(second)).terminal
    // The owner-principal inventory is derived from actual Service ownership.
    // A terminal id alone is insufficient to address a different session.
    assert.deepEqual(h.service.list({}).map(row => [row.sessionId, row.terminalId])
      .sort((left, right) => left[0].localeCompare(right[0])),
    [[request.sessionId, a.id], [second.sessionId, b.id]])
    assert.deepEqual(h.service.list({ sessionId: request.sessionId }).map(row => row.id), [a.id])
    assert.deepEqual(h.service.list({ sessionId: second.sessionId }).map(row => row.id), [b.id])
    // A scoped mutation cannot use another owner's terminal id.
    assert.throws(() => h.service.input({ sessionId: request.sessionId, id: b.id, text: 'x' }), /终端不属于当前会话/)
    assert.equal((await h.service.close({ sessionId: request.sessionId, id: a.id })).exitCode, null)
    assert.deepEqual(h.service.list({}), [{ ...b, terminalId: b.id, sessionId: second.sessionId }])
    assert.equal((await h.service.close({ sessionId: second.sessionId, id: b.id })).exitCode, null)
    assert.deepEqual(h.service.list({}), [])
    console.info('native service probe: owner-principal inventory maps each terminal only to its owning live session and drops confirmed rows')
  } finally { await shut().catch(() => {}) }
}

async function inventoryUnconfirmedOwnership() {
  const h = await harness(false, new Error('terminate rejected'))
  const shut = await disposal(h.root)
  try {
    const { terminal } = await h.service.launch(request)
    await assert.rejects(h.service.close({ sessionId: request.sessionId, id: terminal.id }), /未能确认原生进程退出/)
    // Failed close keeps the original owner relation, so an operator can
    // still find the terminal that needs cleanup confirmation.
    const rows = h.service.list({})
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, terminal.id)
    assert.equal(rows[0].terminalId, terminal.id)
    assert.equal(rows[0].sessionId, request.sessionId)
    assert.equal(rows[0].status, 'cleaning')
    assert.equal(rows[0].exitCode, null)
    assert.equal(h.terminations(), 1)
    console.info('native service probe: owner-principal inventory retains an unconfirmed terminal with its original owner')
  } finally { await shut().catch(() => {}) }
}

await firstSubscriptionFailure()
await failedCloseRecovery()
await boundedSlowObservation()
await sharedCleanupFailure()
await resizeForwarding()
await inventoryOwnership()
await inventoryUnconfirmedOwnership()
