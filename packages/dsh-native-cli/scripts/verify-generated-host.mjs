#!/usr/bin/env node
/** Compare a freshly generated Host directory with the committed blob as raw bytes. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptPath = fileURLToPath(import.meta.url)
const packageRoot = resolve(dirname(scriptPath), '..')
const committedModulePath = 'packages/dsh-native-cli/lib/index.mjs'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export function readCommittedHost(cwd = packageRoot) {
  const result = spawnSync('git', ['show', `HEAD:${committedModulePath}`], {
    cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`cannot read HEAD:${committedModulePath}: ${result.stderr.toString('utf8').trim()}`)
  return result.stdout
}

export function assertGeneratedHost(outputDir, committed) {
  const directory = resolve(outputDir)
  let entries
  try { entries = readdirSync(directory, { withFileTypes: true }) }
  catch (error) { throw new Error(`cannot read generated output directory ${directory}: ${error.message}`) }
  const names = entries.map(entry => entry.name).sort()
  if (entries.length !== 1 || entries[0].name !== 'index.mjs' || !entries[0].isFile()) {
    throw new Error(`generated output must contain only a regular index.mjs, got ${JSON.stringify(names)}`)
  }
  const actual = readFileSync(join(directory, 'index.mjs'))
  if (!actual.equals(committed)) {
    let first = 0
    while (first < Math.min(actual.length, committed.length) && actual[first] === committed[first]) first++
    const where = first === Math.min(actual.length, committed.length) ? 'end of shorter buffer' : `byte ${first}`
    throw new Error(
      `generated Host differs from HEAD:${committedModulePath} (raw bytes, first difference at ${where}): ` +
      `generated ${actual.length} bytes sha256=${sha256(actual)}; ` +
      `committed ${committed.length} bytes sha256=${sha256(committed)}. ` +
      'Run pnpm exec tsdown --config tsdown.host.config.ts in packages/dsh-native-cli, review the diff, and commit lib/index.mjs.',
    )
  }
  return { byteLength: actual.length, sha256: sha256(actual) }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]).toLowerCase() === scriptPath.toLowerCase()
if (isMain) {
  try {
    if (process.argv[2] === undefined) throw new Error('usage: node scripts/verify-generated-host.mjs <fresh-output-directory>')
    const result = assertGeneratedHost(process.argv[2], readCommittedHost())
    console.log(`Generated native Host matches HEAD:${committedModulePath} byte-for-byte (${result.byteLength} bytes, SHA-256 ${result.sha256}).`)
  } catch (error) {
    console.error(`Native generated Host verification failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
