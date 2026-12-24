#!/usr/bin/env node
/** Runs inside a consumer that installed only the packed native package. */
import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, sep } from 'node:path'
import { parseManifestJson } from './native-pack-policy.mjs'

const specifier = '@sophiadata-ai/dsh-native-cli'
const require = createRequire(import.meta.url)
const manifestPath = require.resolve(`${specifier}/package.json`)
const installedRoot = realpathSync(dirname(manifestPath))
assert.ok(installedRoot.startsWith(realpathSync(process.cwd()) + sep), 'package must resolve inside the consumer')

const manifest = parseManifestJson(readFileSync(manifestPath, 'utf8'))
assert.equal(manifest.name, specifier)
assert.notEqual(manifest.private, true)
assert.deepEqual(manifest.publishConfig, { access: 'public', registry: 'https://registry.npmjs.org/' })
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
assert.equal(manifest.main, './lib/index.mjs')

const host = await import(specifier)
const hostExports = Object.keys(host).sort()
assert.deepEqual(hostExports, ['apply', 'inject', 'loadNativeAdapter', 'waitNativeProcessesAbsent'])
assert.equal(typeof host.apply, 'function')
assert.equal(typeof host.loadNativeAdapter, 'function')

const registrations = []
globalThis.window = {
  __ModuleLoader__: {
    load(registration) { registrations.push(registration) },
  },
}
await import(`${specifier}/client`)
assert.equal(registrations.length, 1)
const registration = registrations[0]
assert.equal(registration.id, specifier)
assert.equal(typeof registration.factory, 'function')

const requiredModules = []
const reactStub = { default: {} }
const client = registration.factory(id => {
  requiredModules.push(id)
  if (id === 'react') return reactStub
  throw new Error(`unexpected runtime require from client factory: ${id}`)
})
assert.deepEqual(Object.keys(client).sort(), ['apply', 'inject'])
assert.equal(typeof client.apply, 'function')
assert.deepEqual(client.inject, ['slots', 'sessions', 'remote'])
assert.deepEqual(requiredModules, ['react'])

console.log(`INSTALLED_NATIVE_SMOKE_OK ${JSON.stringify({
  package: manifest.name,
  private: manifest.private ?? false,
  bundlePatch: manifest.dsh.bundle.patch,
  hostExports,
  clientRegistration: registration.id,
  clientExports: Object.keys(client).sort(),
  clientRequiredModules: requiredModules,
  source: 'installed-tarball-only',
})}`)
