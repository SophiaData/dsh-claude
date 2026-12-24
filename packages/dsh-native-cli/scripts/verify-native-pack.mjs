#!/usr/bin/env node
/** Offline, read-only package preflight for @sophiadata-ai/dsh-native-cli.
 * `npm pack --dry-run --json --ignore-scripts --offline` reports the real
 * allowlisted tarball manifest without creating a tarball, installing
 * dependencies, authenticating to a registry, or publishing. Publication is
 * a separate tag-gated workflow. Syntax checks run only on the committed lib
 * bundles during CI. */
import { readFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import {
  EXPECTED_EXPORTS,
  EXPECTED_PACKED_FILES,
  PACKAGE_NAME,
  RUNTIME_BUNDLES,
  exportsMatchContract,
  isAllowedPackedFile,
  parseManifestJson,
  requiredPackedFiles,
} from './native-pack-policy.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifestSource = readFileSync(resolve(root, 'package.json'), 'utf8')

function fail(message) {
  console.error(`Native package verification failed: ${message}`)
  process.exit(1)
}

let manifest
try {
  manifest = parseManifestJson(manifestSource)
} catch (error) {
  fail(`package.json is not an unambiguous JSON object: ${error instanceof Error ? error.message : String(error)}`)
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
if (manifest.private === true) fail('package.json must not be private when prepared for npm publication')
if (manifest.publishConfig?.access !== 'public'
  || manifest.publishConfig?.registry !== 'https://registry.npmjs.org/') {
  fail('publishConfig must declare public access on the npm registry')
}
if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml') {
  fail('dsh.bundle.patch must point to ./cordis.patch.yml')
}
if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(manifest.version)) {
  fail('invalid package version')
}
if (!Array.isArray(manifest.files) || manifest.files.length === 0
  || manifest.files.some(entry => typeof entry !== 'string' || /[\\:*?"<>|]|^\/|\.\./.test(entry))) {
  fail('package.json files allowlist must contain only safe relative entries')
}
if (!exportsMatchContract(manifest)) fail(`exports must contain exactly ${JSON.stringify(EXPECTED_EXPORTS)}`)
if (manifest.main !== './lib/index.mjs') fail(`main must be ./lib/index.mjs (got ${String(manifest.main)})`)

const REQUIRED_FILES = requiredPackedFiles(manifest)
if (JSON.stringify(REQUIRED_FILES) !== JSON.stringify([...EXPECTED_PACKED_FILES])) {
  fail('required packed files do not match the exact package contract')
}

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
    || !isAllowedPackedFile(path, manifest)) {
    fail(`unexpected file outside the declared native package allowlist: ${String(path)}`)
  }
  if (packed.has(path)) fail(`duplicate packed path: ${path}`)
  packed.add(path)
}
for (const required of REQUIRED_FILES) {
  if (!packed.has(required)) fail(`missing required packed file: ${required}`)
}
if (packed.size !== EXPECTED_PACKED_FILES.length) {
  fail(`packed file count must equal the exact ${EXPECTED_PACKED_FILES.length}-file contract`)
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
  `Verified native package preflight: ${manifest.name}@${manifest.version} (publishable, ${packed.size} packed files, ${REQUIRED_FILES.length} required entries, ${RUNTIME_BUNDLES.length} syntax-checked bundles; dry-run only)`,
)
