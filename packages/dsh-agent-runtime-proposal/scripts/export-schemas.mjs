#!/usr/bin/env node
/** Regenerate protocol/v1 from the runtime Zod contract. Run in CI or explicitly, never at Host load. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const output = resolve(process.argv[2] ?? join(here, '..', 'protocol', 'v1'))
const { runtimeProtocolSchemaDocuments } = await import(pathToFileURL(join(here, '..', 'src', 'schema-documents.ts')).href)
mkdirSync(output, { recursive: true })
const documents = runtimeProtocolSchemaDocuments()
for (const [filename, document] of Object.entries(documents)) {
  writeFileSync(join(output, filename), `${JSON.stringify(document, null, 2)}\n`, 'utf8')
}
console.log(`Wrote ${Object.keys(documents).length} proposal schema documents to ${output}`)
