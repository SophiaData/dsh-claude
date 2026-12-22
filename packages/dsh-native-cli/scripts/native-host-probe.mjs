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
  constructor(ctx) { super(ctx, 'remoteAccess'); this.calls = []; this.allowedKinds = new Set() }
  decide(request) {
    this.calls.push(request)
    return this.allowedKinds.has(request.principal.kind)
      ? { kind: 'allow' } : { kind: 'deny', reason: 'probe-policy-denies-global' }
  }
}
const ptys = []
const backend = {
  spawn() {
    const emitter = new EventEmitter()
    const pid = 6100 + ptys.length
    const pty = Object.assign(emitter, {
      pid, process: { pid }, kill() {}, write() {}, resize() {},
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
  const allowed = await gateway.invokeRpc('nativeTerminals/list', { args: {} }, new AbortController().signal, guestPeer)
  assert.equal(allowed.ok, true)
  assert.deepEqual(allowed.value.map(row => [row.sessionId, row.terminalId]), expectedOwnership)
  assert.equal(policy.calls.length, 2)
  console.info('native host probe: policy-authorized global list returns owner-bound non-empty rows; no independent owner-only check')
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
      const mounted = await browser.get('remote.nativeTerminals').list({})
      console.info('native host probe: real Client.list returned', mounted.ok, mounted.ok ? mounted.value : mounted.error?.code)
      assert.equal(mounted.ok, true)
      assert.deepEqual(mounted.value.map(row => [row.sessionId, row.terminalId]), expectedOwnership)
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
