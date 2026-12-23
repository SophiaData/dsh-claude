import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assertGeneratedClient } from '../scripts/verify-generated-client.mjs'

function withOutput(files: Record<string, string | Buffer>, check: (directory: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-native-client-drift-'))
  try {
    for (const [name, contents] of Object.entries(files)) {
      const target = join(directory, name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, contents)
    }
    check(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

describe('fresh generated native client verification', () => {
  const committed = Buffer.from('const value = 1;\n')

  it('reports the size and SHA-256 of an exact raw-byte match', () => {
    withOutput({ 'client.js': Buffer.from(committed) }, directory => {
      expect(assertGeneratedClient(directory, committed)).toEqual({
        byteLength: committed.length,
        sha256: '8de5c07db8deb3b75dedd9b5bc999669936cea181ae0033c27c4e2071a6e434d',
      })
    })
  })

  it('rejects CRLF and older content at the raw-byte boundary', () => {
    withOutput({ 'client.js': 'const value = 1;\r\n' }, directory => {
      expect(() => assertGeneratedClient(directory, committed)).toThrow(/raw bytes, first difference at byte 16/)
    })
    withOutput({ 'client.js': 'const value = 0;\n' }, directory => {
      expect(() => assertGeneratedClient(directory, committed)).toThrow(/generated client differs/)
    })
  })

  it('requires exactly one generated client file and no stale extras', () => {
    withOutput({}, directory => {
      expect(() => assertGeneratedClient(directory, committed)).toThrow(/must contain only a regular client\.js/)
    })
    withOutput({ 'client.js': committed, 'stale.js': 'old\n' }, directory => {
      expect(() => assertGeneratedClient(directory, committed)).toThrow(/must contain only a regular client\.js/)
    })
    withOutput({ 'nested/client.js': committed }, directory => {
      expect(() => assertGeneratedClient(directory, committed)).toThrow(/must contain only a regular client\.js/)
    })
  })
})
