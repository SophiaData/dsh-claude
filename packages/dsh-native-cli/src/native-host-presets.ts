/**
 * Official registry entries for the experimental terminal preview.
 *
 * These presets intentionally contribute no Agent plugins. Their only job is
 * to make the terminal previews selectable through DSH's own preset roster.
 * They do not provide a model loop, DSH tools, durable CLI history or approval
 * routing; the native CLI remains a separate process owned by this package.
 */
export interface NativeTerminalPresetDefinition {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly order: number
  readonly plugins: readonly never[]
}

export const NATIVE_TERMINAL_PRESETS: readonly NativeTerminalPresetDefinition[] = Object.freeze([
  {
    id: 'native-cli-claude', name: 'Claude · 原生终端（实验）', order: 60, plugins: [],
    description: '终端预览，不是 DSH Agent 后端：在会话主区显示本机 Claude CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。',
  },
  {
    id: 'native-cli-codex', name: 'Codex · 原生终端（实验）', order: 61, plugins: [],
    description: '终端预览，不是 DSH Agent 后端：在会话主区显示本机 Codex CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。',
  },
  {
    id: 'native-cli-agy', name: 'Agy · 原生终端（实验）', order: 62, plugins: [],
    description: '终端预览，不是 DSH Agent 后端：在会话主区显示本机 Agy CLI 的真实终端。不提供 DSH 工具、模型路由、共享历史或审批审计。',
  },
])

export interface NativePresetRegistrar {
  register(definition: NativeTerminalPresetDefinition): Promise<() => Promise<void>>
}

/**
 * Register the roster as one all-or-nothing operation. On a partial failure,
 * already accepted definitions are disposed in reverse order. Unloading the
 * returned disposer likewise withdraws all of this package's declarations.
 */
export async function registerNativeTerminalPresets(registry: NativePresetRegistrar): Promise<() => Promise<void>> {
  if (typeof registry?.register !== 'function') throw new TypeError('官方 Agent 预设注册接口不可用')
  const releases: Array<() => Promise<void>> = []
  const releaseAll = async () => {
    const failures: unknown[] = []
    for (const release of releases.reverse()) {
      try { await release() } catch (error) { failures.push(error) }
    }
    releases.length = 0
    if (failures.length > 0) throw new AggregateError(failures, '原生终端预览预设未能全部注销')
  }
  try {
    for (const definition of NATIVE_TERMINAL_PRESETS) {
      const release = await registry.register({
        id: definition.id, name: definition.name, description: definition.description,
        order: definition.order, plugins: [],
      })
      if (typeof release !== 'function') throw new TypeError(`官方预设 ${definition.id} 未返回注销句柄`)
      releases.push(release)
    }
  } catch (error) {
    try { await releaseAll() } catch (cleanupError) { throw new AggregateError([error, cleanupError], '注册原生终端预览预设失败且清理未完成') }
    throw error
  }
  let disposed = false
  return async () => {
    if (disposed) return
    disposed = true
    await releaseAll()
  }
}

export interface NativePresetOwner {
  readonly agentPresets: NativePresetRegistrar
  effect(execute: () => Promise<() => Promise<void>>, label?: string): unknown
}

/** Bind the roster to the plugin's cleanup effect, without importing the PTY service. */
export async function mountNativePresetRoster(ctx: NativePresetOwner): Promise<void> {
  await ctx.effect(() => registerNativeTerminalPresets(ctx.agentPresets),
    'native-cli: experimental official terminal preview presets')
}
