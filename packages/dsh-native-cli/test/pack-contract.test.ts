import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  EXPECTED_EXPORTS,
  EXPECTED_PACKED_FILES,
  PACKAGE_NAME,
  exportsMatchContract,
  isAllowedPackedFile,
  normalizePackedPath,
  parseManifestJson,
  requiredPackedFiles,
} from '../scripts/native-pack-policy.mjs'

const manifest = { main: './lib/index.mjs' }

describe('native package allowlist contract', () => {
  it('deduplicates normalized required paths before counting them', () => {
    expect(EXPECTED_PACKED_FILES).toEqual(['THIRD_PARTY_NOTICES.md', 'lib/client.js', 'lib/index.mjs', 'package.json'])
    expect(requiredPackedFiles(manifest)).toEqual(EXPECTED_PACKED_FILES)
    expect(new Set(requiredPackedFiles(manifest)).size).toBe(4)
    expect(normalizePackedPath('./lib/index.mjs')).toBe('lib/index.mjs')
    expect(Object.values(EXPECTED_EXPORTS)).toContain('./lib/client.js')
  })

  it('allows exactly the runtime bundles, manifest, and third-party notice', () => {
    for (const path of EXPECTED_PACKED_FILES) expect(isAllowedPackedFile(path, manifest)).toBe(true)
    for (const path of ['lib/debug.map', 'lib/nested/client.js', 'lib/.client.js', 'lib/server.mjs', 'lib/index.mjs.bak']) {
      expect(isAllowedPackedFile(path, manifest)).toBe(false)
    }
  })

  it('requires the exact export key set and targets', () => {
    expect(exportsMatchContract({ exports: { ...EXPECTED_EXPORTS } })).toBe(true)
    for (const exports of [
      { ...EXPECTED_EXPORTS, './rogue': './lib/rogue.js' },
      { ...EXPECTED_EXPORTS, './client': './lib/other.js' },
      { ...EXPECTED_EXPORTS, './package.json': './lib/index.mjs' },
      { '.': './lib/index.mjs', './client': './lib/client.js' },
      null,
      [EXPECTED_EXPORTS],
    ]) expect(exportsMatchContract({ exports })).toBe(false)
  })

  it('parses the real manifest and distinct keys in separate objects', () => {
    const manifest = parseManifestJson(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(manifest.name).toBe(PACKAGE_NAME)
    expect(exportsMatchContract(manifest)).toBe(true)
    expect(parseManifestJson('{"items":[{"key":1},{"key":2}],"text":"\\\"][}{\\\\","nested":{"key":3}}'))
      .toEqual({ items: [{ key: 1 }, { key: 2 }], text: '"][}{\\', nested: { key: 3 } })
  })

  it('rejects raw duplicate keys and escape-spelled keys that decode to the same name', () => {
    for (const raw of [
      '{"main":"./lib/index.mjs","main":"./lib/other.mjs"}',
      '{"main":"./lib/index.mjs","\\u006dain":"./lib/other.mjs"}',
      '{"exports":{"./client":"./lib/client.js","./client":"./lib/rogue.js"}}',
      '{"exports":{"./client":"./lib/client.js","./cl\\u0069ent":"./lib/rogue.js"}}',
      '{"exports":{"./client":"./lib/client.js",".\\u002fclient":"./lib/rogue.js"}}',
    ]) expect(() => parseManifestJson(raw)).toThrow(/Duplicate JSON object key: /)
    expect(() => parseManifestJson('[]')).toThrow('package manifest must be a JSON object')
    expect(() => parseManifestJson('{"main":}')).toThrow(SyntaxError)
  })

  it('accepts deeply nested unique-key metadata and still finds a deep escaped duplicate', () => {
    const depth = 20_000
    const unique = `{"meta":${'['.repeat(depth)}0${']'.repeat(depth)}}`
    expect(() => parseManifestJson(unique)).not.toThrow()
    const duplicate = `{"meta":${'{"k":'.repeat(depth)}{"x":1,"\\u0078":2}${'}'.repeat(depth)}}`
    expect(() => parseManifestJson(duplicate)).toThrow(/Duplicate JSON object key: "x"/)
  })
})
