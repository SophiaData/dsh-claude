import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { z } from 'zod'
import { createWebConnectionRpc, nativeClientContribution } from '../src/client-remote.js'
import { NativeTerminalService } from '../src/terminal-service.ts'

// This is an in-memory carrier, not a process-level authenticated Connection
// or a Desktop installation. No credentials, real Desktop profile, HTTP server,
// or CLI executable is used. The fixture only advertises the two injected
// services and its lifetime; the transport, parser and gateway belong to DSH.
class AgentDirectory extends Service {
  static inject = []
  constructor(ctx) { super(ctx, 'agents') }
  get(id) { return this.store.get(id) }
}
const root = new Context()
let stage = 'composition'
let service, peer
try {
  root.plugin(TypertRegistry)
  root.plugin(AgentDirectory)
  service = root.plugin(NativeTerminalService, {})
  await root.start()
  const gateway = new TypertGatewayService(root, TypertGatewayService.Config({}))
  const gatewayPeer = new AbortController()
  peer = { principal: { kind: 'owner' }, signal: gatewayPeer.signal }
  const remote = createWebConnectionRpc(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    const endpoint = new URL(String(_url)).pathname.split('/').filter(Boolean).slice(1).join('/')
    const result = await gateway.invokeRpc(endpoint, request.payload, new AbortController().signal, peer)
    return new Response(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result }), { headers: { 'content-type': 'application/json' } })
  })
  stage = 'invoke-unregistered'
  const unregistered = await remote.call('/api', 'nativeTerminals/list', { args: {} })
  console.info('native host probe: unregistered RPC result', unregistered.ok, unregistered.ok ? unregistered.value : unregistered.error?.code)
  assert.equal(unregistered.ok, false)
  assert.equal(unregistered.error.code, 'gateway/invocation-unavailable')
  // The production service still exports SRC JSON. Install just its existing
  // list signature (no new business method or authorization shortcut) into this
  // isolated registry to see what a generated transport must provide. If this
  // call is unavailable, the UI cannot yet reach the candidate over HTTP.
  const info = nativeClientContribution(z)
  const descriptor = info.resolve().methods['nativeTerminals/list']
  const contributed = root.plugin((fiber) => {
    const parsed = descriptor.parameters[0]
    const wire = descriptor.parameters.length === 1 && parsed.name === 'request' ? {
      name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: parsed.codec,
    } : undefined
    if (!wire) throw new Error('native probe: host parameter is not the expected single request object')
    fiber.typert.register({ package: info.package, face: 'host', model: descriptor, schemas: [],
      invocations: [{
        ...descriptor, id: `native-probe#${descriptor.namespace}/${descriptor.method}`,
        parameters: [wire], result: { mode: 'src-json' },
      }],
    })
  })
  await root.start()
  stage = 'invoke-registered'
  try {
    const result = await remote.call('/api', 'nativeTerminals/list', { args: {} })
    console.info('native host probe: real Gateway returned', result.ok, result.ok ? result.value : result.error?.code)
    assert.equal(result.ok, true, 'the candidate list method needs HTTP-usable strict registration')
    assert.deepEqual(result.value, [])
    // Now run our actual browser declaration through the installed Client.
    // This is an offline, owner-only fixture, not an authenticated Desktop.
    const browserPeer = new AbortController()
    const browser = new Context()
    browser.plugin((fiber) => {
      fiber.typert.register({
        package: info.package, face: 'client', schemas: [], model: info.package,
        invocations: info.descriptors.map((d, index) => ({
          id: `native-client-probe#${index}`,
          ...d,
          parameters: d.parameters.map((parameter) => ({
            ...parameter, source: 'json', codec: parameter.strictCodec,
          })),
        })),
      })
      installConnection(fiber, {
        interactions: 'none',
        transport: {
          rpc: {
            call: (_channel, endpoint, payload, signal) => gateway.invokeRpc(endpoint, payload, signal ?? new AbortController().signal, { principal: peer.principal, signal: browserPeer.signal }),
          },
        },
      })
    })
    await browser.start()
    stage = 'client-mount'
    const disposeRemote = await browser.remote.$mount(nativeClientContribution(z))
    stage = 'client-list'
    const mounted = await browser.get('remote.nativeTerminals').list({})
    console.info('native host probe: real Client.list returned', mounted.ok, mounted.ok ? mounted.value : mounted.error?.code)
    assert.equal(mounted.ok, true)
    assert.deepEqual(mounted.value, [])
    await disposeRemote()
    await browser.stop()
  } finally {
    await contributed.dispose()
  }
} catch (error) {
  console.info('native host probe failed at', stage, error.code ?? error.name, error.message)
  throw error
} finally {
  await root.stop()
  await service?.dispose?.()
  await root.get('nativeTerminals')?.terminals.dispose()
}
