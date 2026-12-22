// CI-only Windows check of the committed Host bundle's default node-pty adapter.
// Uses a generated .cmd shim and a benign echo child, never an installed CLI or credentials.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadNativeAdapter, waitNativeProcessesAbsent } from '../lib/index.mjs'
import { isProcessPresent } from '../src/session-lifecycle.ts'
import { NativeTerminalManager } from '../src/terminal-manager.ts'

if (process.platform !== 'win32' || process.env.NATIVE_SMOKE_CONSOLE !== 'ci') throw new Error('explicit Windows CI-only console smoke required')
if (!process.env.RUNNER_TEMP) throw new Error('requires the ephemeral CI runner directory')
const root = path.join(process.env.RUNNER_TEMP, 'native-host-probe')
mkdirSync(root, { recursive: true })
const token = `native-host-${process.pid}-${Date.now()}`
const directory = realpathSync(mkdtempSync(path.join(root, `${token}-`)))
const script = path.join(directory, 'echo.cjs')
const shim = path.join(directory, 'probe.cmd')
writeFileSync(script, [
  "const args=process.argv.slice(2)",
  "process.stdout.write('READY:'+JSON.stringify(args)+'\\n')",
  "if(args.includes('--serve')){setInterval(()=>{},60000)} else {",
  "let input=''",
  "process.stdin.setEncoding('utf8')",
  "process.stdin.on('data',chunk=>{input+=chunk;if(input.includes('\\r')){process.stdout.write('ECHO:'+Buffer.from(input).toString('hex')+'\\n');process.exit(0)}})",
  "}",
].join('\n'))
writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const expected = ['--probe', 'two words', 'a&b', '(safe)', 'semi;colon', '$dollar', 'caret^sign']

function manager(args) {
  const m = new NativeTerminalManager(loadNativeAdapter(), {
    codexPath: shim, env: process.env, graceMs: 6000,
    presetOverride: { codex: { name: 'Probe', command: shim, configKey: 'codexPath', args, resumeFlag: 'resume', versionArgs: [], install: '' } },
    releaseExited: async (_id, pid, pty) => { await waitNativeProcessesAbsent(pty, pid, 3000) },
  })
  return m
}
async function waitReady(m, id, seen) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const output = Buffer.concat([Buffer.from(m.replay(id).bytes), ...seen]).toString('utf8')
    if (output.includes('READY:')) return output
    await delay(25)
  }
  throw new Error('default adapter did not deliver probe output')
}
function matchingProcesses() {
  const query = `@(Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq 'cmd.exe' -or $_.Name -eq 'node.exe') -and $_.CommandLine -like '*${token}*' } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress`
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', windowsHide: true }).trim()
  if (!output) return []
  const value = JSON.parse(output)
  return Array.isArray(value) ? value.map(Number) : [Number(value)]
}

const normal = manager(expected)
const serving = manager(['--serve'])
try {
  const request = { preset: 'codex', cwd: directory, cols: 200, rows: 28 }
  const row = await normal.createSession(request)
  const seen = []
  normal.subscribe(row.id, event => { if (event.type === 'output') seen.push(Buffer.from(event.bytes)) })
  const output = await waitReady(normal, row.id, seen)
  const line = /READY:(\[[^\r\n]*\])/.exec(output)
  assert.ok(line, 'missing READY line')
  assert.deepEqual(JSON.parse(line[1]), expected)
  normal.write(row.id, Buffer.from('z\r'))
  let deadline = Date.now() + 5000
  while (Date.now() < deadline && normal.getSession(row.id)?.status !== 'exited') await delay(25)
  const final = Buffer.concat([Buffer.from(normal.replay(row.id).bytes), ...seen]).toString('utf8')
  assert.match(final, /ECHO:7a0d0a/)
  assert.deepEqual(await normal.closeSession(row.id), 0)
  assert.equal(normal.getSession(row.id), undefined)

  const foreground = await serving.createSession(request)
  const foregroundSeen = []
  serving.subscribe(foreground.id, event => { if (event.type === 'output') foregroundSeen.push(Buffer.from(event.bytes)) })
  await waitReady(serving, foreground.id, foregroundSeen)
  const before = matchingProcesses()
  assert.ok(before.length >= 2, `expected cmd and node probe processes, saw ${JSON.stringify(before)}`)
  assert.ok(before.includes(foreground.pid), 'public PTY pid was not the running child')
  const code = await serving.closeSession(foreground.id)
  assert.ok(code === null || Number.isInteger(code), 'unexpected forced close receipt')
  assert.equal(serving.getSession(foreground.id), undefined)
  assert.equal(isProcessPresent(foreground.pid), false)
  deadline = Date.now() + 2000
  while (Date.now() < deadline && matchingProcesses().length) await delay(25)
  assert.deepEqual(matchingProcesses(), [], 'cmd/node descendant still running after confirmed close')
  console.log(JSON.stringify({ scope: 'committed Host bundle default Windows adapter smoke', argsMatched: true, exactInputEcho: true, normalExitCode: 0, forcedCloseExitCode: code, trackedProcessesBeforeClose: before.sort((a,b)=>a-b), remainingAfterClose: [] }))
} finally {
  await normal.dispose().catch(() => {})
  await serving.dispose().catch(() => {})
}
// node-pty can retain native/worker handles after all owned processes and
// listeners are gone. All assertions above have settled; exit normally instead
// of keeping the CI step open until its watchdog.
process.exit(0)
