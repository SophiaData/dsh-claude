import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runtimeProtocolSchemaDocuments } from '../src/schema-documents.ts'

const protocolDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'protocol', 'v1')

describe('committed cross-process JSON Schema v1', () => {
  it('contains exactly the documents generated from the runtime Zod contract', () => {
    const documents = runtimeProtocolSchemaDocuments()
    const expectedNames = Object.keys(documents).sort()
    expect(readdirSync(protocolDir).filter(name => name.endsWith('.schema.json')).sort()).toEqual(expectedNames)
    expect(expectedNames).toEqual([
      'binding.schema.json', 'capabilities.schema.json', 'command.schema.json', 'event.schema.json',
      'open-request.schema.json', 'receipt.schema.json', 'resume-request.schema.json',
    ])
    for (const name of expectedNames) {
      const committed: unknown = JSON.parse(readFileSync(join(protocolDir, name), 'utf8'))
      expect(committed, `${name} 与当前 Zod 契约不一致；先在云端运行 export-schemas 并提交生成文件`).toEqual(documents[name])
    }
  })

  it('declares draft 2020-12 schemas and strict object closure', () => {
    const documents = runtimeProtocolSchemaDocuments()
    for (const document of Object.values(documents)) {
      expect((document as Record<string, unknown>).$schema).toBe('https://json-schema.org/draft/2020-12/schema')
      expect((document as Record<string, unknown>).$id).toMatch(/^urn:sophiadata-ai:dsh-agent-runtime-proposal:v1:/)
    }
    const eventText = JSON.stringify(documents['event.schema.json'])
    expect(eventText).toContain('session.quiescent')
    expect(eventText).toContain('approval.requested')
    expect(eventText).toContain('"additionalProperties":false')
    expect(JSON.stringify(documents['receipt.schema.json'])).toContain('outcome-unknown')
    expect(JSON.stringify(documents['command.schema.json'])).toContain('command.approval-decide')
  })
})
