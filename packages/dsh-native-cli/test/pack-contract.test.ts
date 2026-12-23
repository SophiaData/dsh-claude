import { describe, expect, it } from 'vitest'
import {
  EXPECTED_EXPORTS,
  EXPECTED_PACKED_FILES,
  exportsMatchContract,
  isAllowedPackedFile,
  normalizePackedPath,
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
})
