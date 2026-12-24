import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const rootDir = join(packageDir, '..', '..')
const packageJson = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as Record<string, unknown>
const rootPackage = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
  name: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  exports?: unknown
  dsh?: unknown
}

describe('proposal stays outside production surfaces', () => {
  it('is a private package with no DSH manifest, installable export or root dependency edge', () => {
    expect(packageJson.name).toBe('@sophiadata-ai/dsh-agent-runtime-proposal')
    expect(packageJson.private).toBe(true)
    expect(packageJson).not.toHaveProperty('dsh')
    expect(packageJson).not.toHaveProperty('exports')
    expect(packageJson).not.toHaveProperty('main')
    expect(packageJson).not.toHaveProperty('files')
    for (const group of [rootPackage.dependencies, rootPackage.devDependencies, rootPackage.peerDependencies,
      rootPackage.optionalDependencies]) {
      expect(group ?? {}).not.toHaveProperty(packageJson.name as string)
    }
    expect(JSON.stringify(rootPackage.exports)).not.toContain('dsh-agent-runtime-proposal')
    expect(JSON.stringify(rootPackage.dsh)).not.toContain('dsh-agent-runtime-proposal')
    expect(readFileSync(join(rootDir, 'cordis.patch.yml'), 'utf8')).not.toContain('dsh-agent-runtime-proposal')
  })

  it('keeps the fixture clearly test-only and free of DSH or subprocess imports', () => {
    const fixture = readFileSync(join(packageDir, 'src', 'memory-fixture.ts'), 'utf8')
    const contract = readFileSync(join(packageDir, 'src', 'contract.ts'), 'utf8')
    expect(fixture).toContain('TEST DOUBLE ONLY')
    expect(fixture).not.toMatch(/@deepseek-ai|node:child_process|node-pty|spawn\(|execFile|createRequire/)
    expect(contract).not.toMatch(/@deepseek-ai|node:child_process|node-pty|createRequire/)
    expect(fixture).toContain('implements RuntimeProvider')
    expect(contract).toMatch(/not\s+\*?\s*imported by any DSH component/)
  })
})
