/** Experimental bundle entry. Native terminals are opt-in and do not replace the Chat route. */
import { createRequire } from 'node:module'
import { NativeTerminalService } from './terminal-service.ts'
import { trackedProcessIds, waitProcessesAbsent } from './session-lifecycle.ts'
import { presets, resolveExecutable, type LaunchConfig, type PresetId } from './presets.ts'
import { availablePreviewPresetIds, mountNativePresetRoster } from './native-host-presets.ts'

type ServiceConfig = NonNullable<ConstructorParameters<typeof NativeTerminalService>[1]>

/** Optional process adapter for a deployment that can verify its native handles. */
export interface NativeDeploymentConfig extends LaunchConfig {
  ringBytes?: number; maxSessions?: number; graceMs?: number
  backend?: ServiceConfig['backend']
  releaseExited?: ServiceConfig['releaseExited']
}

/** The default confirmation checks every public numeric PID on the original
 * owned PTY handle. It does not claim ports or an arbitrary descendant tree. */
export async function waitNativeProcessesAbsent(pty:{pid?:unknown;process?:unknown}, pid:number, graceMs:number):Promise<void>{
  await waitProcessesAbsent(trackedProcessIds(pty,pid),graceMs)
}

export function loadNativeAdapter(): NonNullable<ServiceConfig['backend']> {
  if (process.platform !== 'win32') throw new Error('当前平台的交互适配尚未验证')
  // Optional installation: the native host only loads the binding when its
  // default adapter is actually used, not while importing this plugin.
  const pty = createRequire(import.meta.url)('node-pty')
  if (typeof pty?.fork !== 'function') throw new Error('原生 PTY 绑定缺失，不能装载交互适配')
  return {
    // node-pty's Windows fork owns the child and exposes a pid/event API and
    // kill(); it does not expose the terminate() used by the synthetic adapter.
    spawn(argv, cwd, env, cols, rows, rawCommandLine) {
      // node-pty accepts a raw Windows command line string, unlike its argv
      // encoder which backslash-escapes cmd.exe's /c payload incorrectly.
      return pty.fork(argv[0], rawCommandLine ?? argv.slice(1), {
        name: 'xterm-256color', cols, rows, cwd, env, useConptyDll: false,
      })
    },
    async terminate(p: { pid?: unknown; kill?: unknown }, graceMs: number) {
      const pid = Number(p?.pid)
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('原生 PTY 缺少可确认的公开 PID')
      if (typeof p?.kill !== 'function') throw new Error('原生 PTY 缺少公开的终止控制')
      try {
        p.kill()
      } catch (cause) {
        throw new Error('原生 PTY 终止调用失败', { cause })
      }
      // Public node-pty kill() terminates the console process list. Only an
      // independent liveness observation counts as the cleanup confirmation.
      await waitNativeProcessesAbsent(p, pid, graceMs)
    },
  }
}

export const inject = ['agents', 'agentPresets', 'typert']
export async function apply(ctx: any, config: NativeDeploymentConfig = {}) {
  const { backend, releaseExited, ...limits } = config
  // Only offer a preview entry when its own CLI executable can be resolved.
  // An empty preset must never advertise an unavailable terminal capability.
  const env = config.env ?? process.env
  const cli = presets(config, env)
  const resolved: Partial<Record<PresetId, string>> = {}
  for (const id of ['claude', 'codex', 'agy'] as const) {
    const executable = resolveExecutable(cli[id].command, env, process.platform)
    if (executable !== undefined) resolved[id] = executable
  }
  const previewIds = availablePreviewPresetIds(resolved)
  const graceMs = limits.graceMs ?? 1500
  ctx.plugin(NativeTerminalService, {
    ...limits, graceMs,
    backend: backend ?? loadNativeAdapter(),
    // A normal exit is followed by an OS liveness check of the owned public
    // pid. This confirms that pid is gone; it does not claim descendant-tree
    // or ConPTY port release. A deployment may supply a stronger proof.
    releaseExited: releaseExited ?? (async (_id: string, pid: number, pty: { pid: number; process?: { pid?: number } }) => {
      await waitNativeProcessesAbsent(pty, pid, graceMs)
    }),
  })
  // The official roster entries are owned by this plugin's lifetime. They are
  // deliberately empty compositions: selecting one advertises the real native
  // terminal preview, not DSH Agent tools, routing or approvals.
  await mountNativePresetRoster(ctx, previewIds)
}
