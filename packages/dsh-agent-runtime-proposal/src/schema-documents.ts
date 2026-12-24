/** Derive the committed JSON Schema documents from the same Zod definitions used at runtime. */
import { z } from 'zod'
import {
  PROPOSAL_SCHEMA_NAMESPACE,
  openRuntimeRequestSchema,
  resumeRuntimeRequestSchema,
  runtimeBindingSchema,
  runtimeCapabilitiesSchema,
  runtimeCommandSchema,
  runtimeEventSchema,
  runtimeReceiptSchema,
} from './contract.ts'

const documents = {
  capabilities: runtimeCapabilitiesSchema,
  binding: runtimeBindingSchema,
  'open-request': openRuntimeRequestSchema,
  'resume-request': resumeRuntimeRequestSchema,
  command: runtimeCommandSchema,
  receipt: runtimeReceiptSchema,
  event: runtimeEventSchema,
} as const

export function runtimeProtocolSchemaDocuments(): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [name, schema] of Object.entries(documents)) {
    const generated = z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
    result[`${name}.schema.json`] = {
      $id: `${PROPOSAL_SCHEMA_NAMESPACE}:${name}`,
      ...generated,
    }
  }
  return result
}
