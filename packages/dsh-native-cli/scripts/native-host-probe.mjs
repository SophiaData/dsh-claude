import assert from 'node:assert/strict'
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
  constructor(ctx) { super(ctx, 'agents') }
  get(id) { return this.store.get(id) }
}
const root = new Context()
let stage = 'composition'
let service, peer
try {
  await root.plugin(TypertRegistry)
  await root.plugin(AgentDirectory)
  service = await root.plugin(NativeTerminalService, {})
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
  assert.deepEqual(direct.value, [])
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
      assert.deepEqual(mounted.value, [])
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
