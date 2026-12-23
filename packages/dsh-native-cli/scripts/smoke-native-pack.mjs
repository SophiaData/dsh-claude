#!/usr/bin/env node
/** Pack the real tarball, install it in a fresh consumer, and run a minimal
 * Host/Client load. Dependency install scripts are disabled; this checks the
 * installed package boundary, not PTY binary loading or a real CLI launch. */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXPECTED_PACKED_FILES, PACKAGE_NAME, parseManifestJson } from './native-pack-policy.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const manifest = parseManifestJson(readFileSync(join(root, 'package.json'), 'utf8'))
let work

class SmokeError extends Error {}

function requireThat(condition, message) {
  if (!condition) throw new SmokeError(message)
}

function resolveNpmCli() {
  const nodeDir = dirname(process.execPath)
  const candidates = [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const npmCli = candidates.find(path => existsSync(path))
  requireThat(npmCli !== undefined, `could not find npm-cli.js for ${process.execPath}`)
  return npmCli
}

function runNpm(args, cwd, workDir, timeout = 240_000) {
  const env = {
    ...process.env,
    npm_config_cache: join(workDir, 'npm-cache'),
    npm_config_update_notifier: 'false',
  }
  // On Windows run npm's JavaScript entry directly as argv, without a command shell.
  // POSIX keeps resolving npm through PATH, also without a shell.
  const [command, commandArgs] = process.platform === 'win32'
    ? [process.execPath, [resolveNpmCli(), ...args]]
    : ['npm', args]
  const result = spawnSync(command, commandArgs, {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw new SmokeError(result.error.message)
  return result
}

function outputFailure(step, result) {
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim()
  return `${step} exited ${result.status ?? 'without a status'}${output ? `: ${output.slice(-2_000)}` : ''}`
}

try {
  work = mkdtempSync(join(tmpdir(), 'dsh-native-pack-smoke-'))
  const packed = runNpm(
    ['pack', '--json', '--ignore-scripts', '--pack-destination', work],
    root,
    work,
  )
  requireThat(packed.status === 0, outputFailure('npm pack', packed))
  let packMetadata
  try {
    packMetadata = JSON.parse(packed.stdout)
  } catch {
    throw new SmokeError('npm pack did not return JSON metadata')
  }
  requireThat(Array.isArray(packMetadata) && packMetadata.length === 1,
    'npm pack must emit exactly one archive')
  const [archive] = packMetadata
  requireThat(archive?.name === PACKAGE_NAME && archive?.version === manifest.version,
    'packed archive identity does not match package.json')
  const tarball = resolve(work, archive.filename)
  requireThat(existsSync(tarball), 'npm pack did not create the reported tarball')
  const actualFiles = (archive.files ?? []).map(entry => entry?.path).sort()
  requireThat(JSON.stringify(actualFiles) === JSON.stringify([...EXPECTED_PACKED_FILES]),
    `tarball file set differs from the exact native package contract: ${JSON.stringify(actualFiles)}`)

  const consumer = join(work, 'consumer')
  mkdirSync(consumer)
  writeFileSync(join(consumer, 'package.json'), `${JSON.stringify({
    name: 'native-cli-installed-smoke',
    private: true,
    type: 'module',
  }, null, 2)}\n`)
  copyFileSync(join(here, 'probe-installed-native.mjs'), join(consumer, 'probe.mjs'))
  copyFileSync(join(here, 'native-pack-policy.mjs'), join(consumer, 'native-pack-policy.mjs'))

  const installed = runNpm([
    'install', '--ignore-scripts', '--no-audit', '--no-fund',
    '--no-save', '--package-lock=false', tarball,
  ], consumer, work)
  requireThat(installed.status === 0, outputFailure('isolated npm install', installed))

  const probe = spawnSync(process.execPath, [join(consumer, 'probe.mjs')], {
    cwd: consumer,
    env: { ...process.env, npm_config_cache: join(work, 'npm-cache') },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (probe.error) throw new SmokeError(probe.error.message)
  requireThat(probe.status === 0, outputFailure('installed package probe', probe))
  const evidence = (probe.stdout ?? '').trim().split(/\r?\n/u)
    .find(line => line.startsWith('INSTALLED_NATIVE_SMOKE_OK '))
  requireThat(evidence !== undefined, 'installed package probe did not print its evidence marker')
  console.log(`Verified installed native package: ${PACKAGE_NAME}@${manifest.version} (${actualFiles.length} tarball files, isolated consumer, npm install --ignore-scripts)`)
  console.log(`Smoke workspace: ${work}`)
  console.log(evidence)
} catch (error) {
  console.error(`Native installed-package smoke failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  if (work !== undefined) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch (error) {
      console.error(`Could not clean the temporary smoke directory: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  }
}
