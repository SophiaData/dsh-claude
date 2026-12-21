/** Experimental bundle entry. Native terminals are opt-in and do not replace the Chat route. */
import { createRequire } from 'node:module'
import { NativeTerminalService } from './terminal-service.ts'
import { nativePtyAdapter, waitProcessAbsent } from './session-lifecycle.ts'
import type { LaunchConfig } from './presets.ts'

type ServiceConfig = NonNullable<ConstructorParameters<typeof NativeTerminalService>[1]>

/** Optional process adapter for a deployment that can verify its native handles. */
export interface NativeDeploymentConfig extends LaunchConfig {
  ringBytes?: number; maxSessions?: number; graceMs?: number
  backend?: ServiceConfig['backend']
  releaseExited?: ServiceConfig['releaseExited']
}

function loadNativeAdapter(): NonNullable<ServiceConfig['backend']> {
  if (process.platform !== 'win32') throw new Error('当前平台的交互适配尚未验证')
  // Optional installation: the native host only loads the binding when its
  // default adapter is actually used, not while importing this plugin.
  const pty = createRequire(import.meta.url)('node-pty')
  if (typeof pty?.fork !== 'function') throw new Error('原生 PTY 绑定缺失，不能装载交互适配')
  return {
    ...nativePtyAdapter(pty),
    // node-pty's Windows fork owns the child and exposes the matching public
    // pid/event methods. nativePtyAdapter's terminate remains unchanged.
    spawn(argv, cwd, env, cols, rows) {
      return pty.fork(argv[0], argv.slice(1), {
        name: 'xterm-256color', cols, rows, cwd, env, useConptyDll: false,
      })
    },
  }
}

export const inject = ['agents', 'typert']
export function apply(ctx: any, config: NativeDeploymentConfig = {}) {
  const { backend, releaseExited, ...limits } = config
  const graceMs = limits.graceMs ?? 1500
  ctx.plugin(NativeTerminalService, {
    ...limits, graceMs,
    backend: backend ?? loadNativeAdapter(),
    // A normal exit is followed by an OS liveness check of the owned public
    // pid. This confirms that pid is gone; it does not claim descendant-tree
    // or ConPTY port release. A deployment may supply a stronger proof.
    releaseExited: releaseExited ?? (async (_id: string, pid: number) => {
      await waitProcessAbsent(pid, graceMs)
    }),
  })
}
