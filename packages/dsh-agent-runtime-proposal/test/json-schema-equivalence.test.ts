import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Ajv2020 } from 'ajv/dist/2020.js'
import type { ValidateFunction } from 'ajv'
import { describe, expect, it } from 'vitest'
import {
  PROPOSAL_RUNTIME_PRESET_ID,
  openRuntimeRequestSchema,
  resumeRuntimeRequestSchema,
  runtimeBindingSchema,
  runtimeCapabilitiesSchema,
  runtimeCommandSchema,
  runtimeEventSchema,
  runtimeReceiptSchema,
} from '../src/contract.ts'

const protocolDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'protocol', 'v1')
const schemaNames = ['capabilities', 'binding', 'open-request', 'resume-request', 'command', 'receipt', 'event'] as const
type SchemaName = typeof schemaNames[number]

const schemas: Record<SchemaName, import('zod').ZodType> = {
  capabilities: runtimeCapabilitiesSchema,
  binding: runtimeBindingSchema,
  'open-request': openRuntimeRequestSchema,
  'resume-request': resumeRuntimeRequestSchema,
  command: runtimeCommandSchema,
  receipt: runtimeReceiptSchema,
  event: runtimeEventSchema,
}

const ajv = new Ajv2020({ allErrors: true, strict: true })
const validators: Record<SchemaName, ValidateFunction> = Object.fromEntries(schemaNames.map(name => {
  const document: unknown = JSON.parse(readFileSync(join(protocolDir, `${name}.schema.json`), 'utf8'))
  return [name, ajv.compile(document as object)]
})) as Record<SchemaName, ValidateFunction>

function expectEquivalent(name: SchemaName, value: unknown, accepted: boolean): void {
  const zod = schemas[name].safeParse(value)
  const json = validators[name](value)
  expect(zod.success, `Zod mismatch for ${name}: ${zod.success ? 'accepted' : zod.error.issues[0]?.message}`).toBe(accepted)
  expect(json, `JSON Schema mismatch for ${name}: ${ajv.errorsText(validators[name].errors)}`).toBe(accepted)
  expect(json, `Zod and independent JSON Schema disagree for ${name}`).toBe(zod.success)
}

function without(value: object, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
}

const disabled = { toolPolicy: 'disabled' }
const capabilities = {
  protocolVersion: 1, kind: 'runtime.capabilities', providerId: 'proposal.memory-fixture.v1',
  presetIds: [PROPOSAL_RUNTIME_PRESET_ID],
  features: { resume: true, cancel: true, toolApproval: true },
  limits: { maxPromptChars: 1_000_000 },
}
const binding = {
  protocolVersion: 1, kind: 'runtime.binding', providerId: 'proposal.memory-fixture.v1',
  presetId: PROPOSAL_RUNTIME_PRESET_ID, bindingId: 'binding-1', sessionId: 'session-1', generation: 1,
  resumeRef: 'rr-1', workingDirectory: 'C:\\fixture\\workspace', permissionPolicy: disabled,
  minCursor: 0, headCursor: 0,
}
const open = {
  protocolVersion: 1, kind: 'session.open', openId: 'open-1', presetId: PROPOSAL_RUNTIME_PRESET_ID,
  sessionId: 'session-1', workingDirectory: '/fixture/workspace', permissionPolicy: disabled,
}
const resume = {
  protocolVersion: 1, kind: 'session.resume', presetId: PROPOSAL_RUNTIME_PRESET_ID,
  sessionId: 'session-1', workingDirectory: '/fixture/workspace', permissionPolicy: disabled,
  resumeRef: 'rr-1', expectedGeneration: 1,
}
const approvalPolicy = { toolPolicy: 'approval-required', allowedTools: ['fixture.read', 'fixture.write'] }
const commandBase = { protocolVersion: 1, commandId: 'cmd-1', sessionId: 'session-1', generation: 1 }
const submitCommand = { ...commandBase, kind: 'command.submit', prompt: '  Reply briefly.  ' }
const approvalCommand = {
  ...commandBase, kind: 'command.approval-decide', turnId: 'turn-1', approvalId: 'approval-1', decision: 'approve',
}
const cancelCommand = { ...commandBase, kind: 'command.cancel' }
const releaseCommand = { ...commandBase, kind: 'command.release' }
const commands = [submitCommand, approvalCommand, cancelCommand, releaseCommand]

const receiptBase = { protocolVersion: 1, commandId: 'cmd-1', sessionId: 'session-1', generation: 1, cursor: 2 }
const receiptBaseKind = { ...receiptBase, kind: 'command.submit' }
const receipts = [
  { ...receiptBaseKind, status: 'accepted', turnId: 'turn-1' },
  { ...receiptBaseKind, kind: 'command.cancel', status: 'accepted' },
  { ...receiptBaseKind, kind: 'command.release', status: 'completed' },
  { ...receiptBaseKind, status: 'rejected', code: 'permission-denied' },
  { ...receiptBaseKind, kind: 'command.cancel', status: 'outcome-unknown', reason: 'acceptance-unknown' },
]

const eventBase = { protocolVersion: 1, seq: 1, sessionId: 'session-1', generation: 1 }
const events = [
  { ...eventBase, kind: 'turn.started', turnId: 'turn-1', submitCommandId: 'cmd-1' },
  { ...eventBase, kind: 'text.delta', turnId: 'turn-1', delta: 'hello' },
  { ...eventBase, kind: 'text.completed', turnId: 'turn-1', text: 'hello' },
  {
    ...eventBase, kind: 'tool.started', turnId: 'turn-1', toolCallId: 'tool-1', toolName: 'fixture.read',
    summary: 'Read one fixture value.',
  },
  { ...eventBase, kind: 'tool.completed', turnId: 'turn-1', toolCallId: 'tool-1', outcome: 'completed' },
  {
    ...eventBase, kind: 'approval.requested', turnId: 'turn-1', approvalId: 'approval-1', toolCallId: 'tool-1',
    toolName: 'fixture.read', summary: 'Read one fixture value.',
  },
  {
    ...eventBase, kind: 'approval.resolved', turnId: 'turn-1', approvalId: 'approval-1', decision: 'denied',
    decisionCommandId: 'cmd-2',
  },
  { ...eventBase, kind: 'cancel.observed', turnId: 'turn-1', cancelCommandId: 'cmd-3' },
  { ...eventBase, kind: 'turn.finished', turnId: 'turn-1', outcome: 'cancelled' },
  { ...eventBase, kind: 'session.quiescent' },
]

describe('Zod contract and committed draft 2020-12 JSON Schemas agree under Ajv', () => {
  const validAndInvalid: Record<SchemaName, { valid: unknown[]; invalid: unknown[] }> = {
    capabilities: {
      valid: [capabilities],
      invalid: [
        { ...capabilities, protocolVersion: 2 }, { ...capabilities, extra: true },
        without(capabilities, 'limits'), { ...capabilities, presetIds: ['claude'] },
        { ...capabilities, features: { resume: true, cancel: false, toolApproval: true } },
        { ...capabilities, features: { resume: true, cancel: true, toolApproval: 'yes' } },
        { ...capabilities, limits: { maxPromptChars: 0 } }, { ...capabilities, limits: { maxPromptChars: 1.5 } },
        { ...capabilities, providerId: 'Bad Provider' },
      ],
    },
    binding: {
      valid: [binding, { ...binding, permissionPolicy: approvalPolicy }],
      invalid: [
        without(binding, 'resumeRef'), { ...binding, extra: true }, { ...binding, generation: 0 },
        { ...binding, generation: 1.5 }, { ...binding, resumeRef: 'rr bad' },
        { ...binding, workingDirectory: '/fixture/bad\npath' }, { ...binding, minCursor: -1 },
        { ...binding, headCursor: Number.MAX_SAFE_INTEGER + 1 },
        { ...binding, permissionPolicy: { toolPolicy: 'approval-required' } },
        { ...binding, permissionPolicy: { ...approvalPolicy, autoApprove: true } },
      ],
    },
    'open-request': {
      valid: [open, { ...open, permissionPolicy: approvalPolicy }],
      invalid: [
        without(open, 'openId'), { ...open, openId: '   ' }, { ...open, extra: true },
        { ...open, presetId: 'claude' }, { ...open, kind: 'session.resume' },
        { ...open, permissionPolicy: { toolPolicy: 'approval-required', allowedTools: [] } },
        { ...open, permissionPolicy: disabled, allowedTools: ['fixture.read'] },
      ],
    },
    'resume-request': {
      valid: [resume, { ...resume, permissionPolicy: approvalPolicy }],
      invalid: [
        without(resume, 'expectedGeneration'), { ...resume, expectedGeneration: 0 },
        { ...resume, expectedGeneration: 1.5 }, { ...resume, extra: true },
        { ...resume, resumeRef: 'rr\nsecret' }, { ...resume, kind: 'session.open' },
        { ...resume, permissionPolicy: { toolPolicy: 'approval-required', allowedTools: ['bad tool'] } },
      ],
    },
    command: {
      valid: commands,
      invalid: [
        without(approvalCommand, 'turnId'), { ...approvalCommand, turnId: '   ' },
        { ...approvalCommand, decision: 'allow' }, { ...approvalCommand, kind: 'command.cancel' },
        { ...submitCommand, prompt: '' }, { ...submitCommand, prompt: ' \n\t\r ' },
        { ...submitCommand, prompt: '\u00a0\u2007\u202f\ufeff' }, { ...submitCommand, prompt: 'a'.repeat(1_000_001) },
        { ...submitCommand, extra: true }, { ...cancelCommand, prompt: 'not allowed here' },
        without(submitCommand, 'prompt'),
        { ...submitCommand, protocolVersion: 2 }, { ...submitCommand, generation: 0 },
        { ...submitCommand, generation: 1.5 }, { ...submitCommand, commandId: 'cmd with spaces' },
        without(submitCommand, 'commandId'), { ...commandBase, kind: 'command.rewind' },
      ],
    },
    receipt: {
      valid: receipts,
      invalid: [
        without(receipts[0]!, 'status'), { ...receipts[0], extra: true }, { ...receipts[0], status: 'failed' },
        { ...receipts[0], status: 'completed' }, { ...receipts[0], turnId: 'turn with spaces' },
        { ...receiptBaseKind, status: 'rejected' }, { ...receiptBaseKind, status: 'rejected', code: 'maybe' },
        { ...receiptBaseKind, status: 'outcome-unknown' },
        { ...receiptBaseKind, status: 'outcome-unknown', reason: 'unknown' },
        { ...receipts[0], cursor: -1 }, { ...receipts[0], cursor: 1.5 },
        { ...receipts[0], kind: 'command.rewind' }, { ...receipts[0], generation: 0 },
      ],
    },
    event: {
      valid: events,
      invalid: [
        without(events[0]!, 'sessionId'), { ...events[0], extra: true }, { ...events[0], seq: 0 },
        { ...events[0], seq: 1.5 }, { ...events[0], generation: 0 }, { ...events[0], kind: 'turn.rewound' },
        without(events[3]!, 'summary'), { ...events[3], summary: 'x'.repeat(8193) },
        { ...events[4], outcome: 'success' }, without(events[4]!, 'toolCallId'),
        { ...events[5], summary: 'x'.repeat(8193) }, { ...events[6], decision: 'allowed' },
        { ...events[7], cancelCommandId: 'bad id' }, { ...events[8], outcome: 'completed-ok' },
        { ...events[1], delta: '' }, { ...events[2], text: 'x'.repeat(4_000_001) },
        { ...events[9], turnId: 'turn-1' }, { ...events[0], sessionId: 'bad session' },
      ],
    },
  }

  for (const name of schemaNames) {
    it(`accepts every valid and rejects every invalid ${name} sample in both validators`, () => {
      for (const value of validAndInvalid[name].valid) expectEquivalent(name, value, true)
      for (const value of validAndInvalid[name].invalid) expectEquivalent(name, value, false)
    })
  }

  it('uses the same Unicode code-point string limits and whitespace rule in both validators', () => {
    // A non-BMP character is two UTF-16 code units but one Unicode code point.
    // Zod 4 numeric .max() and JSON Schema maxLength would diverge at these boundaries.
    const emoji = '\u{1F600}'
    expectEquivalent('event', { ...events[4], summary: emoji.repeat(8192) }, true)
    expectEquivalent('event', { ...events[4], summary: emoji.repeat(8193) }, false)
    expectEquivalent('open-request', { ...open, workingDirectory: emoji.repeat(32768) }, true)
    expectEquivalent('open-request', { ...open, workingDirectory: emoji.repeat(32769) }, false)
    expectEquivalent('command', { ...submitCommand, prompt: emoji.repeat(1_000_000) }, true)
    expectEquivalent('command', { ...submitCommand, prompt: emoji.repeat(1_000_001) }, false)
    expectEquivalent('command', { ...submitCommand, prompt: '  \u{1F600} allowed  ' }, true)
    expectEquivalent('command', { ...submitCommand, prompt: '\u00a0\u2007\u202f\ufeff' }, false)
  })
})
