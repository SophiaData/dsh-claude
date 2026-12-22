#!/usr/bin/env node
/** Offline, read-only package preflight for @sophiadata-ai/dsh-native-cli.
 * `npm pack --dry-run --json --ignore-scripts --offline` reports the real
 * allowlisted tarball manifest without creating a tarball, installing
 * dependencies, authenticating to a registry, or publishing (private stays
 * true). Syntax checks run only on the committed lib bundles during CI. */
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const PACKAGE_NAME = '@sophiadata-ai/dsh-native-cli'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))

const EXPECTED_EXPORTS = {
  '.': './lib/index.mjs',
  './client': './lib/client.js',
  './package.json': './package.json',
}
const normalizePackedPath = value => typeof value === 'string' ? value.replace(/^\.\//u, '') : value
const REQUIRED_FILES = [
  'package.json',
  'THIRD_PARTY_NOTICES.md',
  ...new Set([manifest.main, ...Object.values(EXPECTED_EXPORTS)].map(normalizePackedPath)),
]
const RUNTIME_BUNDLES = ['lib/index.mjs', 'lib/client.js']
const ALLOWED_FILES = /^(?:package\.json|THIRD_PARTY_NOTICES\.md|lib\/[A-Za-z0-9@._/-]+)$/

function fail(message) {
  console.error(`Native package verification failed: ${message}`)
  process.exit(1)
}

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (result.error) fail(result.error.message)
  return result
}

if (manifest.name !== PACKAGE_NAME) fail(`unexpected package name: ${String(manifest.name)}`)
if (manifest.private !== true) fail('package.json must keep "private": true until separately authorized to publish')
if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(manifest.version)) {
  fail('invalid package version')
}
if (!Array.isArray(manifest.files) || manifest.files.length === 0
  || manifest.files.some(entry => typeof entry !== 'string' || /[\\:*?"<>|]|^\/|\.\./.test(entry))) {
  fail('package.json files allowlist must contain only safe relative entries')
}
for (const [key, value] of Object.entries(EXPECTED_EXPORTS)) {
  if (manifest.exports?.[key] !== value) fail(`exports[${JSON.stringify(key)}] must be ${value}`)
}
if (manifest.main !== './lib/index.mjs') fail(`main must be ./lib/index.mjs (got ${String(manifest.main)})`)

// On Windows npm.cmd is a batch shim; invoke it only through cmd.exe.
const args = ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline']
const windows = process.platform === 'win32'
const result = run(
  windows ? (process.env.ComSpec ?? 'cmd.exe') : 'npm',
  windows ? ['/d', '/s', '/c', 'npm pack --dry-run --json --ignore-scripts --offline'] : args,
)
if (result.status !== 0) {
  fail(`npm pack dry run failed (exit ${result.status ?? 'unknown'}): ${(result.stderr ?? '').slice(0, 1_000)}`)
}
let packs
try {
  packs = JSON.parse(result.stdout)
} catch {
  fail('npm pack did not produce a JSON file list')
}
if (!Array.isArray(packs) || packs.length !== 1
  || packs[0]?.name !== manifest.name || packs[0]?.version !== manifest.version
  || !Array.isArray(packs[0]?.files)) {
  fail('npm pack metadata does not match package.json')
}

const packed = new Set()
for (const entry of packs[0].files) {
  const path = entry?.path
  if (typeof path !== 'string' || path.length === 0 || path.includes('\\')
    || path.split('/').some(part => !part || part === '.' || part === '..')
    || !ALLOWED_FILES.test(path)) {
    fail(`unexpected file outside the declared native package allowlist: ${String(path)}`)
  }
  if (packed.has(path)) fail(`duplicate packed path: ${path}`)
  packed.add(path)
}
for (const required of REQUIRED_FILES) {
  if (!packed.has(required)) fail(`missing required packed file: ${required}`)
}
for (const bundle of RUNTIME_BUNDLES) {
  if (!packed.has(bundle)) fail(`missing runtime bundle: ${bundle}`)
  const absolute = resolve(root, bundle)
  if (!existsSync(absolute)) fail(`runtime bundle does not exist on disk: ${bundle}`)
  const checked = run(process.execPath, ['--check', absolute])
  if (checked.status !== 0) {
    fail(`node --check failed for ${bundle}: ${(checked.stderr ?? '').slice(0, 1_000)}`)
  }
}
console.log(
  `Verified native package preflight: ${manifest.name}@${manifest.version} (private, ${packed.size} packed files, ${REQUIRED_FILES.length} required entries, ${RUNTIME_BUNDLES.length} syntax-checked bundles; dry-run only)`,
)
