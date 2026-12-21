import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import TypertGatewayService from '@deepseek-ai/dsh-api-gateway'
import { createWebConnectionRpc } from '../src/client-remote.js'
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
let service, peer
try {
  root.plugin(TypertRegistry)
  root.plugin(AgentDirectory)
  service = root.plugin(NativeTerminalService, {})
  await root.start()
  const gateway = new TypertGatewayService(root, TypertGatewayService.Config({}))
  peer = { principal: { kind: 'owner' } }
  const remote = createWebConnectionRpc(async (_url, init) => {
    const request = JSON.parse(String(init?.body))
    const endpoint = new URL(String(_url)).pathname.split('/').filter(Boolean).slice(1).join('/')
    const result = await gateway.invokeRpc(endpoint, request.payload, new AbortController().signal, peer)
    return new Response(JSON.stringify({ type: 'server-response', rpcId: request.rpcId, result }), { headers: { 'content-type': 'application/json' } })
  })
  await assert.rejects(() => remote.call('/api', 'nativeTerminals/list', { args: {} }), (error) => {
    console.info('native host probe:', error.code, error.message)
    assert.equal(error.code, 'gateway/invocation-unavailable')
    return true
  })
  console.info('native host probe: real Gateway rejected missing method registration')
} finally {
  await root.stop()
  await service?.dispose?.()
  await root.get('nativeTerminals')?.terminals.dispose()
}
