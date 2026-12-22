import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { expect, it } from 'vitest'
import { invocation, resolveExecutable } from '../src/presets.ts'
import { NativeTerminalManager } from '../src/terminal-manager.ts'

it('prefers a Windows executable or command shim over npm POSIX shell shim', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-native-path-'))
  try {
    writeFileSync(join(directory, 'codex'), '#!/bin/sh\n')
    writeFileSync(join(directory, 'codex.cmd'), '@echo off\n')
    expect(resolveExecutable('codex', { PATH: directory }, 'win32')).toBe(join(directory, 'codex.cmd'))
    writeFileSync(join(directory, 'codex.exe'), '')
    expect(resolveExecutable('codex', { PATH: directory }, 'win32')).toBe(join(directory, 'codex.exe'))
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps a raw cmd.exe remainder for the Windows ConPTY fork', () => {
  const result = invocation('C:\\Tools With Spaces\\codex.cmd', ['exec', 'two words', '--flag', 'a&b'], 'win32')
  expect(result.file.toLowerCase()).toMatch(/cmd\.exe$/)
  expect(result.args.slice(0, 4)).toEqual(['/d', '/v:off', '/s', '/c'])
  expect(result.verbatim).toBe(false)
  expect(result.rawCommandLine).toBe(result.args.join(' '))
  expect(result.rawCommandLine).toBe('/d /v:off /s /c ""C:\\Tools With Spaces\\codex.cmd" "exec" "two words" "--flag" "a&b""')
  expect(result.rawCommandLine).not.toContain('\\"')
  for (const unsafe of ['%PATH%', '!DELAYED!', 'quote"here', 'trailing\\']) {
    expect(() => invocation('C:\\Tools\\codex.cmd', [unsafe], 'win32')).toThrow('无法按字面传递')
  }
})

it('leaves direct native executables on the argv path', () => {
  const result = invocation('C:\\Tools\\claude.exe', ['--version'], 'win32')
  expect(result.file).toBe('C:\\Tools\\claude.exe')
  expect(result.args).toEqual(['--version'])
  expect(result.rawCommandLine).toBeUndefined()
})

it.runIf(process.platform === 'win32')('passes the resolved npm shim and its raw cmd.exe remainder through the manager', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-native-shim-'))
  try {
    const shim = join(directory, 'codex.cmd')
    writeFileSync(shim, '@echo off\n')
    const pty = Object.assign(new EventEmitter(), {
      pid: 4242, write() {}, resize() {}, kill() {},
      onData(listener: (data: string) => void) { pty.on('data', listener); return { dispose() { pty.off('data', listener) } } },
      onExit(listener: (event: { exitCode: number }) => void) { pty.on('exit', listener); return { dispose() { pty.off('exit', listener) } } },
    })
    let seen: { argv: string[]; raw?: string } | undefined
    const manager = new NativeTerminalManager({
      spawn(argv, _cwd, _env, _cols, _rows, raw) { seen = { argv, raw }; return pty },
      async terminate() {},
    }, {
      env: { PATH: process.env.PATH ?? '' }, codexPath: shim, releaseExited: async () => {},
    })
    try {
      const { id } = await manager.createSession({ preset: 'codex', cwd: directory, cols: 80, rows: 24 })
      expect(seen?.argv[0].toLowerCase()).toMatch(/cmd\.exe$/)
      expect(seen?.raw).toBe(`/d /v:off /s /c ""${shim}""`)
      pty.emit('exit', { exitCode: 0 })
      await manager.releaseExited(id)
    } finally {
      await manager.dispose().catch(() => {})
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
