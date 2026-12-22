import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Context, Service } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import * as gatewayClient from '@deepseek-ai/dsh-api-gateway/client'
import * as connectionClient from '@deepseek-ai/dsh-client-connection/client'
import * as registryClient from '@deepseek-ai/dsh-typert-registry/client'
import { z } from 'zod'
import { nativeClientContribution } from '../src/client-remote.js'
import { nativeInputControlState } from '../src/input-control-core.js'
import { NativeTerminalService } from '../src/terminal-service.ts'

// This is an in-memory carrier, not a process-level authenticated Connection
// or a Desktop installation. No credentials, real Desktop profile, HTTP server,
// or CLI executable is used. The fixture only advertises the two injected
// services and its lifetime; the transport, parser and gateway belong to DSH.
class AgentDirectory extends Service {
  static inject = []
  constructor(ctx) { super(ctx, 'agents'); this.store = new Map() }
  get(id) { return this.store.get(id) }
}
class RemotePolicy extends Service {
  static inject = []
  constructor(ctx) {
    super(ctx, 'remoteAccess'); this.calls = []; this.allowedKinds = new Set()
    this.allowedActions = new Set()
  }
  decide(request) {
    this.calls.push(request)
    return this.allowedKinds.has(request.principal.kind) && this.allowedActions.has(request.action)
      ? { kind: 'allow' } : { kind: 'deny', reason: 'probe-policy-denies-global' }
  }
}
const ptys = []
const writes = []
const backend = {
  spawn() {
    const emitter = new EventEmitter()
    const pid = 6100 + ptys.length
    const pty = Object.assign(emitter, {
      pid, process: { pid }, kill() {}, write(bytes) { writes.push(Buffer.from(bytes).toString('utf8')) }, resize() {},
      onData(listener) { emitter.on('data', listener); return { dispose() { emitter.off('data', listener) } } },
      onExit(listener) { emitter.on('exit', listener); return { dispose() { emitter.off('exit', listener) } } },
    })
    ptys.push(pty)
    return pty
  },
  async terminate() {},
}
const root = new Context()
let stage = 'composition'
let service, peer
try {
  await root.plugin(TypertRegistry)
  await root.plugin(AgentDirectory)
  await root.plugin(RemotePolicy)
  await root.plugin(NativeTerminalService, { backend, env: { PATH: process.env.PATH ?? '' }, codexPath: process.execPath, graceMs: 100 })
  service = root.get('nativeTerminals')
  const policy = root.get('remoteAccess')
  for (const id of ['session-a', 'session-b']) {
    root.get('agents').store.set(id, { id, session: { header: { cwd: process.cwd() } } })
  }
  const terminalA = (await service.launch({ sessionId: 'session-a', preset: 'codex', cols: 80, rows: 24 })).terminal
  const terminalB = (await service.launch({ sessionId: 'session-b', preset: 'codex', cols: 80, rows: 24 })).terminal
  const expectedOwnership = [['session-a', terminalA.id], ['session-b', terminalB.id]]
  const gateway = new TypertGatewayService(root, TypertGatewayService.Config({}))
  const gatewayPeer = new AbortController()
  peer = { principal: { kind: 'owner' }, signal: gatewayPeer.signal }
  const directCall = (endpoint, payload) =>
    gateway.invokeRpc(endpoint, payload, new AbortController().signal, peer)
  stage = 'invoke-host'
  // DSH 0.3's Gateway resolves the visible SRC binding itself; the 0.2 probe's
  // manual host registration is no longer part of the production path.
  const direct = await directCall('nativeTerminals/list', { args: {} })
  console.info('native host probe: real Gateway returned', direct.ok, direct.ok ? direct.value : direct.error?.code)
  assert.equal(direct.ok, true)
  assert.deepEqual(direct.value.map(row => [row.sessionId, row.terminalId]), expectedOwnership)
  assert.equal(policy.calls.length, 0, 'owner call must not be treated as a non-owner policy lookup')
  stage = 'invoke-host-unauthorized'
  const guest = { kind: 'probe-guest', id: 'restricted-peer' }
  const guestPeer = { principal: guest, signal: new AbortController().signal }
  const denied = await gateway.invokeRpc('nativeTerminals/list', { args: {} }, new AbortController().signal, guestPeer)
  console.info('native host probe: real Gateway non-owner without policy', denied.ok, denied.error?.code)
  assert.equal(denied.ok, false)
  assert.equal(denied.error?.code, 'remote-access/denied')
  assert.equal(JSON.stringify(denied).includes(terminalA.id), false)
  assert.equal(JSON.stringify(denied).includes(terminalB.id), false)
  assert.equal(policy.calls.length, 1)
  assert.equal(policy.calls[0].action, 'nativeTerminals/list')
  assert.deepEqual(policy.calls[0].resources, [{ kind: 'global' }])
  stage = 'invoke-host-policy-allowed'
  policy.allowedKinds.add(guest.kind)
  policy.allowedActions.add('nativeTerminals/list')
  const allowed = await gateway.invokeRpc('nativeTerminals/list', { args: {} }, new AbortController().signal, guestPeer)
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowed.value.map(row => [row.sessionId, row.terminalId]), expectedOwnership)
  assert.equal(policy.calls.length, 2)
  console.info('native host probe: policy-authorized global list returns owner-bound non-empty rows; no independent owner-only check')
  stage = 'invoke-host-stream-owner'
  const ownerStream = await gateway.stream({ namespace: 'nativeTerminals', method: 'stream',
    args: { request: { sessionId: 'session-a', id: terminalA.id } }, peer })
  for await (const item of ownerStream) {
    assert.deepEqual(item, { type: 'ready', id: terminalA.id, snapshotBytes: 0 })
    break
  }
  const privateOutput = 'probe-synthetic-private-pty-output'
  ptys[0].emit('data', privateOutput)
  stage = 'invoke-host-stream-list-only-denied'
  const guestAbort = new AbortController()
  const restrictedPeer = { principal: guest, signal: guestAbort.signal }
  const streamRefusal = await gateway.stream({ namespace: 'nativeTerminals', method: 'stream',
    args: { request: { sessionId: 'session-a', id: terminalA.id } }, peer: restrictedPeer }).then(
    () => { throw new Error('list-only guest must not open a terminal stream') },
    error => error,
  )
  console.info('native host probe: list-only guest real stream refusal', streamRefusal.code)
  assert.equal(streamRefusal.code, 'remote-access/denied')
  assert.equal(JSON.stringify(streamRefusal).includes(terminalA.id), false)
  assert.equal(JSON.stringify(streamRefusal).includes(privateOutput), false)
  assert.equal(policy.calls.length, 3)
  assert.equal(policy.calls[2].action, 'nativeTerminals/stream')
  assert.equal(policy.calls[2].principal, guest)
  stage = 'invoke-host-stream-policy-allowed'
  policy.allowedActions.add('nativeTerminals/stream')
  const guestStream = await gateway.stream({ namespace: 'nativeTerminals', method: 'stream',
    args: { request: { sessionId: 'session-a', id: terminalA.id } }, peer: restrictedPeer })
  let observed = ''
  for await (const item of guestStream) {
    if (item.type === 'ready') {
      assert.deepEqual(item, { type: 'ready', id: terminalA.id, snapshotBytes: Buffer.byteLength(privateOutput) })
    } else if (item.type === 'chunk') {
      assert.equal(item.id, terminalA.id)
      observed += Buffer.from(item.b64, 'base64').toString('utf8')
      if (observed.includes(privateOutput)) break
    } else assert.fail('unexpected terminal stream item while reading the synthetic replay')
  }
  assert.equal(observed.includes(privateOutput), true)
  guestAbort.abort()
  assert.equal(policy.calls.length, 4)
  console.info('native host probe: separately allowed stream action reaches live owner-bound terminal; policy, not caller identity, gates guest observation')
  stage = 'invoke-host-input-without-input-action-denied'
  const guestWriteText = 'guest-must-not-reach-pty'
  const writeAbort = new AbortController()
  const inputDenied = await gateway.invokeRpc('nativeTerminals/input',
    { args: { request: { sessionId: 'session-a', id: terminalA.id, text: guestWriteText } } },
    new AbortController().signal, { principal: guest, signal: writeAbort.signal })
  assert.equal(inputDenied.ok, false)
  assert.equal(inputDenied.error?.code, 'remote-access/denied')
  assert.equal(JSON.stringify(inputDenied).includes(terminalA.id), false)
  assert.equal(JSON.stringify(inputDenied).includes(guestWriteText), false)
  assert.deepEqual(writes, [], 'a guest allowed to list and stream must not write without the input action')
  assert.equal(policy.calls.length, 5)
  assert.equal(policy.calls[4].action, 'nativeTerminals/input')
  assert.equal(policy.calls[4].principal, guest)
  writeAbort.abort()
  console.info('native host probe: guest allowed list and stream but not input was refused; synthetic PTY writes stayed empty')
  const info = nativeClientContribution(z)
  stage = 'client-mount'
  try {
    // Now run our actual browser declaration through the installed Client.
    // This is an offline, owner-only fixture, not an authenticated Desktop.
    const browserPeer = new AbortController()
    const browser = new Context()
    try {
      await browser.plugin(registryClient)
      await browser.plugin((fiber) => {
        connectionClient.installConnection(fiber, {
          interactions: 'none',
          transport: {
            rpc: {
              call: (_channel, endpoint, payload, signal) => gateway.invokeRpc(endpoint, payload, signal ?? new AbortController().signal, { principal: peer.principal, signal: browserPeer.signal }),
            },
          },
        })
      })
      await browser.plugin(gatewayClient)
      const remoteClient = browser.get('remote')
      if (!remoteClient) throw new Error('native probe: real ClientRemote was not installed')
      const disposeRemote = await remoteClient.$mount(nativeClientContribution(z))
      stage = 'client-list'
      const client = browser.get('remote.nativeTerminals')
      const mounted = await client.list({})
      console.info('native host probe: real Client.list returned', mounted.ok, mounted.ok ? mounted.value : mounted.error?.code)
      assert.equal(mounted.ok, true)
      assert.deepEqual(mounted.value.map(row => [row.sessionId, row.terminalId]), expectedOwnership)
      stage = 'client-input-control'
      const streamOwner = { principal: peer.principal, signal: new AbortController().signal }
      const unary = async (method, request) => {
        const reply = await client[method](request)
        assert.equal(reply.ok, true, `${method} should be accepted for the owner`)
        return reply.value
      }
      const control = nativeInputControlState({
        row: mounted.value[0],
        transport: {
          list: request => unary('list', request),
          input: request => unary('input', request),
          stream(request, onItem, onFailure) {
            const abort = new AbortController()
            let iterator
            let released = false
            const release = () => {
              if (released) return
              released = true
              abort.abort()
              void iterator?.return?.()
            }
            void (async () => {
              try {
                const stream = await gateway.stream({ namespace: 'nativeTerminals', method: 'stream',
                  args: { request }, peer: { ...streamOwner, signal: abort.signal } })
                iterator = stream[Symbol.asyncIterator]()
                for (;;) {
                  const next = await iterator.next()
                  if (next.done || onItem(next.value) === true) break
                }
              } catch (error) { if (!abort.signal.aborted) onFailure(error) }
            })()
            return release
          },
        },
      })
      for (const forbidden of ['launch', 'resize', 'close']) assert.equal(Object.hasOwn(control, forbidden), false)
      await control.refresh()
      for (let i = 0; i < 100 && control.getSnapshot().phase !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(control.getSnapshot().phase, 'running')
      assert.equal(control.getSnapshot().cols, 80)
      await control.input('control-wire-input')
      assert.deepEqual(writes, ['control-wire-input'])
      control.dispose()
      assert.equal(service.terminals.getSession(terminalA.id)?.status, 'running')
      console.info('native host probe: real Client control lease wrote only its pinned PTY; releasing left the terminal running')
      await disposeRemote()
    } finally {
      await browser.fiber.dispose()
    }
  } finally {}
} catch (error) {
  console.info('native host probe failed at', stage, error.code ?? error.name, error.message)
  throw error
} finally {
  await root.fiber.dispose()
}
