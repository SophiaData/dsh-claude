import { describe, expect, it, vi } from 'vitest'
import {
  NATIVE_TERMINAL_PRESETS, availablePreviewPresetIds, mountNativePresetRoster, registerNativeTerminalPresets, type NativePresetRegistrar,
} from '../src/native-host-presets.ts'
import { nativePresetOfSession } from '../src/native-preset.js'

const allIds = NATIVE_TERMINAL_PRESETS.map(item => item.id)

function registry(options: { failAt?: number; failRelease?: number } = {}) {
  const definitions: any[] = []
  const released: string[] = []
  const registrar: NativePresetRegistrar = {
    async register(definition) {
      if (definitions.length === options.failAt) throw new Error('duplicate preset id')
      definitions.push(definition)
      await Promise.resolve()
      return async () => {
        released.push(definition.id)
        if (definition.id === options.failRelease) throw new Error('unregister failed')
      }
    },
  }
  return { definitions, released, registrar }
}

describe('official terminal preview preset registrations', () => {
  it('uses exactly the three names the client driver recognises', () => {
    expect(NATIVE_TERMINAL_PRESETS.map(item => item.id)).toEqual([
      'native-cli-claude', 'native-cli-codex', 'native-cli-agy',
    ])
    for (const definition of NATIVE_TERMINAL_PRESETS) {
      const sessions = { byId: { s: { projectionValues: { agentPreset: definition.id } } } }
      expect(nativePresetOfSession(sessions as any, 's')).not.toBeNull()
      expect(definition.plugins).toEqual([])
      expect(definition.description).toContain('不是 DSH Agent 后端')
      expect(definition.description).not.toContain('通过本预设')
    }
  })

  it('registers via the official roster API with no DSH Agent plugins and withdraws on dispose', async () => {
    const fake = registry()
    const dispose = await registerNativeTerminalPresets(fake.registrar, allIds)
    expect(fake.definitions).toHaveLength(3)
    expect(fake.definitions.map((item: any) => item.id)).toEqual(NATIVE_TERMINAL_PRESETS.map(item => item.id))
    for (const item of fake.definitions) {
      expect(item.plugins).toEqual([])
      expect(item.name).toContain('实验')
      expect(item.description).toContain('真实终端')
    }
    await dispose()
    expect(fake.released).toEqual(['native-cli-agy', 'native-cli-codex', 'native-cli-claude'])
    await dispose()
    expect(fake.released).toHaveLength(3)
  })

  it('never advertises a preview whose executable is missing or blank', async () => {
    expect([...availablePreviewPresetIds({ claude: 'C:/bin/claude.exe', codex: undefined, agy: '  ' })]).toEqual(['native-cli-claude'])
    expect([...availablePreviewPresetIds({})]).toEqual([])
    const partial = registry()
    const disposePartial = await registerNativeTerminalPresets(partial.registrar, ['native-cli-codex', 'not-ours'])
    expect(partial.definitions.map(item => item.id)).toEqual(['native-cli-codex'])
    await disposePartial()
    expect(partial.released).toEqual(['native-cli-codex'])
    const none = registry()
    const disposeNone = await registerNativeTerminalPresets(none.registrar, availablePreviewPresetIds({}))
    await disposeNone()
    expect(none.definitions).toEqual([])
    expect(none.released).toEqual([])
  })

  it('rolls back a partial registration when a later official definition conflicts', async () => {
    const fake = registry({ failAt: 1 })
    await expect(registerNativeTerminalPresets(fake.registrar, allIds)).rejects.toThrow('duplicate preset id')
    expect(fake.definitions.map(item => item.id)).toEqual(['native-cli-claude'])
    expect(fake.released).toEqual(['native-cli-claude'])
  })

  it('reports both registration and rollback failures instead of hiding a remaining roster entry', async () => {
    const fake = registry({ failAt: 2, failRelease: 'native-cli-codex' })
    await expect(registerNativeTerminalPresets(fake.registrar, allIds)).rejects.toThrow('注册原生终端预览预设失败且清理未完成')
    expect(fake.released).toEqual(['native-cli-codex', 'native-cli-claude'])
  })

  it('rejects a missing or malformed official registry handle before claiming any preset', async () => {
    await expect(registerNativeTerminalPresets(null as any, allIds)).rejects.toThrow('注册接口不可用')
    await expect(registerNativeTerminalPresets({} as any, allIds)).rejects.toThrow('注册接口不可用')
  })

  it('mounts registration as an owned cleanup effect without loading or replacing the Agent loop', async () => {
    const fake = registry()
    let cleanup: undefined | (() => Promise<void>)
    const ctx = {
      agentPresets: fake.registrar,
      effect: vi.fn(async (body: () => Promise<() => Promise<void>>, _label?: string) => { cleanup = await body() }),
    }
    await mountNativePresetRoster(ctx as any, allIds)
    expect(fake.definitions).toHaveLength(3)
    expect(ctx.effect).toHaveBeenCalledTimes(1)
    expect(ctx.effect.mock.calls[0][1]).toContain('terminal preview presets')
    expect(cleanup).toBeTypeOf('function')
    await cleanup!()
    expect(fake.released).toEqual(['native-cli-agy', 'native-cli-codex', 'native-cli-claude'])
  })
})
