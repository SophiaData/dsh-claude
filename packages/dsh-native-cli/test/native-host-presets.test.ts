import { describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import {
  NATIVE_TERMINAL_PRESETS, availablePreviewPresetIds, mountNativePresetRoster, registerNativeTerminalPresets,
  resolvedPreviewPresetIds, type NativePresetRegistrar,
} from '../src/native-host-presets.ts'
import { nativePresetOfSession } from '../src/native-preset.js'
import { inheritedEnv } from '../src/presets.ts'
import { NativeTerminalManager } from '../src/terminal-manager.ts'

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

  it('resolves PATH with the same inherited environment as a real launch', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-native-roster-'))
    try {
      const bin = join(root, 'bin')
      mkdirSync(bin)
      const executable = join(bin, process.platform === 'win32' ? 'claude.cmd' : 'claude')
      writeFileSync(executable, 'fixture executable; never executed by this test')
      if (process.platform !== 'win32') chmodSync(executable, 0o755)
      const sourceEnv = { PATH: bin }
      // Overriding only an unrelated variable must not discard the inherited PATH.
      expect([...resolvedPreviewPresetIds({ env: { UNRELATED_SETTING: '1' } }, sourceEnv)]).toEqual(['native-cli-claude'])
      // An explicit PATH override still wins over the inherited one.
      expect([...resolvedPreviewPresetIds({ env: { PATH: join(root, 'missing') } }, sourceEnv)]).toEqual([])
      // An explicit configured path also uses the same launch configuration.
      expect([...resolvedPreviewPresetIds({ claudePath: executable }, { PATH: '' })]).toEqual(['native-cli-claude'])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('replaces a differently-cased Windows PATH for both roster probes and the returned launch environment', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-native-roster-win-'))
    try {
      const hostBin = join(root, 'host-bin')
      const configuredBin = join(root, 'configured-bin')
      mkdirSync(hostBin); mkdirSync(configuredBin)
      writeFileSync(join(hostBin, 'claude.cmd'), 'fixture; never executed')
      const source = { Path: hostBin, KEEP_HOST_VALUE: 'yes' }
      const override = { PATH: configuredBin }
      const env = inheritedEnv(source, override, 'win32')
      expect(Object.keys(env).filter(key => key.toLowerCase() === 'path')).toEqual(['PATH'])
      expect(env.PATH).toBe(configuredBin)
      expect(env.Path).toBeUndefined()
      expect(env.KEEP_HOST_VALUE).toBe('yes')
      // The host still has claude.cmd, but an explicit empty/other PATH wins.
      expect([...resolvedPreviewPresetIds({ env: override }, source, 'win32')]).toEqual([])
      writeFileSync(join(configuredBin, 'codex.cmd'), 'fixture; never executed')
      expect([...resolvedPreviewPresetIds({ env: override }, source, 'win32')]).toEqual(['native-cli-codex'])
      // Undefined override removes all casing variants instead of inheriting one.
      expect(Object.keys(inheritedEnv(source, { path: undefined }, 'win32'))
        .filter(key => key.toLowerCase() === 'path')).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform === 'win32')('passes only the overridden PATH value and casing to the real PTY spawn boundary', async () => {
    const configured = join(tmpdir(), 'dsh-native-empty-path-override')
    const pty = new EventEmitter() as any
    Object.assign(pty, {
      pid: 0, process: { pid: 0 }, write() {}, resize() {}, kill() {},
      onData(fn: (...args: any[]) => void) { pty.on('data', fn) },
      onExit(fn: (...args: any[]) => void) { pty.on('exit', fn); return { dispose() { pty.off('exit', fn) } } },
    })
    const captured: Array<Record<string, string>> = []
    const adapter = {
      spawn(_argv: string[], _cwd: string, env: Record<string, string>) { captured.push(env); return pty },
      terminate: async () => {},
    }
    const manager = new NativeTerminalManager(adapter as any, {
      env: { PATH: configured }, codexPath: process.execPath, graceMs: 10,
    })
    await manager.createSession({ preset: 'codex', cwd: process.cwd(), cols: 80, rows: 24 })
    expect(captured).toHaveLength(1)
    expect(captured[0]!.PATH).toBe(configured)
    expect(Object.hasOwn(captured[0]!, 'Path')).toBe(false)
    expect(Object.keys(captured[0]!).filter(key => key.toLowerCase() === 'path')).toEqual(['PATH'])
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
