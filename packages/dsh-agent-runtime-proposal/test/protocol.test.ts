import { describe, expect, it } from 'vitest'
import {
  PROPOSAL_RUNTIME_PRESET_ID,
  RUNTIME_PROTOCOL_VERSION,
  parseOpenRuntimeRequest,
  parseRuntimeCommand,
  parseRuntimeEvent,
  parseRuntimeReceipt,
  runtimeCommandFingerprint,
  runtimeOpenRequestFingerprint,
  runtimePermissionPolicySchema,
  openRuntimeRequestSchema,
  runtimeReceiptSchema,
  runtimeSubmitCommandSchema,
} from '../src/contract.ts'

const command = {
  protocolVersion: RUNTIME_PROTOCOL_VERSION,
  kind: 'command.submit',
  commandId: 'cmd-1',
  sessionId: 'session-1',
  generation: 1,
  prompt: 'Reply with a short acknowledgement.',
} as const

describe('v1 wire contract rejects malformed or silently extended messages', () => {
  it('accepts the frozen proposal preset only and rejects an unregistered generic claude id', () => {
    expect(parseOpenRuntimeRequest({
      protocolVersion: 1,
      kind: 'session.open',
      openId: 'open-1',
      presetId: PROPOSAL_RUNTIME_PRESET_ID,
      sessionId: 'session-1',
      workingDirectory: 'C:\\fixture\\workspace',
      permissionPolicy: { toolPolicy: 'disabled' },
    }).presetId).toBe('proposal-runtime-claude-v1')
    expect(openRuntimeRequestSchema.safeParse({
      protocolVersion: 1,
      kind: 'session.open',
      openId: 'open-1',
      presetId: 'claude',
      sessionId: 'session-1',
      workingDirectory: '/workspace',
      permissionPolicy: { toolPolicy: 'disabled' },
    }).success).toBe(false)
  })

  it('rejects unknown properties, unsupported versions and malformed generations at every boundary', () => {
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, extra: true }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, protocolVersion: 2 }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, generation: 0 }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, generation: 1.5 }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, commandId: 'cmd\nX-Evil: 1' }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, prompt: '   ' }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, prompt: ' \n\t\u00a0 ' }).success).toBe(false)
    expect(runtimeSubmitCommandSchema.safeParse({ ...command, prompt: '  useful text  ' }).success).toBe(true)
    expect(() => parseRuntimeCommand({ ...command, kind: 'command.shape-fake' })).toThrow(/runtime\.command 无效/)
    expect(parseRuntimeCommand(command).kind).toBe('command.submit')
  })

  it('requires explicit tools disabled or an allowlist for approval-required permission', () => {
    expect(runtimePermissionPolicySchema.safeParse({ toolPolicy: 'disabled' }).success).toBe(true)
    expect(runtimePermissionPolicySchema.safeParse({ toolPolicy: 'approval-required' }).success).toBe(false)
    expect(runtimePermissionPolicySchema.safeParse({
      toolPolicy: 'approval-required', allowedTools: ['fixture.read'],
    }).success).toBe(true)
    expect(runtimePermissionPolicySchema.safeParse({
      toolPolicy: 'approval-required', allowedTools: [],
    }).success).toBe(false)
    expect(runtimePermissionPolicySchema.safeParse({
      toolPolicy: 'approval-required', allowedTools: ['fixture.read'], autoApprove: true,
    }).success).toBe(false)
  })

  it('distinguishes accepted, completed, rejected and outcome-unknown receipts', () => {
    const base = {
      protocolVersion: 1, kind: 'command.submit', commandId: 'cmd-1', sessionId: 'session-1', generation: 1, cursor: 2,
    } as const
    const accepted = parseRuntimeReceipt({ ...base, status: 'accepted', turnId: 'turn-1' })
    const completed = parseRuntimeReceipt({ ...base, status: 'completed' })
    const rejected = parseRuntimeReceipt({ ...base, status: 'rejected', code: 'stale-generation' })
    const unknown = parseRuntimeReceipt({ ...base, status: 'outcome-unknown', reason: 'acceptance-unknown' })
    expect([accepted.status, completed.status, rejected.status, unknown.status]).toEqual([
      'accepted', 'completed', 'rejected', 'outcome-unknown',
    ])
    expect(runtimeReceiptSchema.safeParse({ ...base, status: 'rejected' }).success).toBe(false)
    expect(runtimeReceiptSchema.safeParse({ ...base, status: 'accepted', outcome: 'maybe' }).success).toBe(false)
    expect(runtimeReceiptSchema.safeParse({ ...base, status: 'outcome-unknown' }).success).toBe(false)
  })

  it('validates structured tool, approval, cancel, completion and quiescence events strictly', () => {
    const base = { protocolVersion: 1, seq: 1, sessionId: 'session-1', generation: 1 } as const
    const events = [
      { ...base, kind: 'turn.started', turnId: 'turn-1', submitCommandId: 'cmd-1' },
      { ...base, kind: 'text.delta', turnId: 'turn-1', delta: 'hello' },
      { ...base, kind: 'text.completed', turnId: 'turn-1', text: 'hello' },
      { ...base, kind: 'tool.started', turnId: 'turn-1', toolCallId: 'tool-1', toolName: 'fixture.read', summary: 'read fixture' },
      { ...base, kind: 'tool.completed', turnId: 'turn-1', toolCallId: 'tool-1', outcome: 'completed' },
      { ...base, kind: 'approval.requested', turnId: 'turn-1', approvalId: 'approval-1', toolCallId: 'tool-1', toolName: 'fixture.read', summary: 'read fixture' },
      { ...base, kind: 'approval.resolved', turnId: 'turn-1', approvalId: 'approval-1', decision: 'denied', decisionCommandId: 'cmd-2' },
      { ...base, kind: 'cancel.observed', turnId: 'turn-1', cancelCommandId: 'cmd-3' },
      { ...base, kind: 'turn.finished', turnId: 'turn-1', outcome: 'cancelled' },
      { ...base, kind: 'session.quiescent' },
    ]
    for (const event of events) expect(parseRuntimeEvent(event).kind).toBe(event.kind)
    expect(runtimeEventSchemaSafeParse({ ...events[0], extra: 'unexpected' })).toBe(false)
    expect(runtimeEventSchemaSafeParse({ ...events[2], seq: 0 })).toBe(false)
    expect(runtimeEventSchemaSafeParse({
      protocolVersion: 1, seq: 1, sessionId: 'session-1', generation: 1,
      kind: 'tool.started', turnId: 'turn-1', toolCallId: 'tool-1', toolName: 'fixture.read',
    })).toBe(false)
    expect(runtimeEventSchemaSafeParse({ ...events[6], decision: 'allowed-by-screenshot' })).toBe(false)
  })

  it('fingerprints command payload independent of JSON key ordering but rejects changed semantics', () => {
    const fingerprint = runtimeCommandFingerprint(command)
    const reordered = Object.fromEntries(Object.entries(command).reverse())
    expect(runtimeCommandFingerprint(reordered as typeof command)).toBe(fingerprint)
    expect(runtimeCommandFingerprint({ ...command, prompt: 'different' })).not.toBe(fingerprint)
    const approval = {
      protocolVersion: 1, kind: 'command.approval-decide', commandId: 'cmd-approve', sessionId: 'session-1',
      generation: 1, turnId: 'turn-1', approvalId: 'approval-1', decision: 'deny',
    } as const
    expect(runtimeCommandFingerprint(approval)).not.toBe(runtimeCommandFingerprint({ ...approval, decision: 'approve' }))
    expect(runtimeCommandFingerprint(approval)).not.toBe(runtimeCommandFingerprint({ ...approval, turnId: 'turn-2' }))
    expect(() => runtimeCommandFingerprint({ ...approval, turnId: undefined } as unknown as typeof approval))
      .toThrow(/runtime\.command 无效/)
  })

  it('fingerprints open requests for lost-reply retry without treating an openId as a new lease', () => {
    const request = {
      protocolVersion: 1, kind: 'session.open', openId: 'open-1', presetId: PROPOSAL_RUNTIME_PRESET_ID,
      sessionId: 'session-1', workingDirectory: '/fixture/workspace', permissionPolicy: { toolPolicy: 'disabled' },
    } as const
    const reordered = Object.fromEntries(Object.entries(request).reverse()) as unknown as typeof request
    expect(runtimeOpenRequestFingerprint(reordered)).toBe(runtimeOpenRequestFingerprint(request))
    for (const changed of [
      { ...request, openId: 'open-2' }, { ...request, sessionId: 'session-2' },
      { ...request, workingDirectory: '/fixture/other' },
      { ...request, permissionPolicy: { toolPolicy: 'approval-required', allowedTools: ['fixture.read'] } },
    ]) expect(runtimeOpenRequestFingerprint(changed as unknown as typeof request)).not.toBe(runtimeOpenRequestFingerprint(request))
    expect(() => runtimeOpenRequestFingerprint({ ...request, presetId: 'claude' } as unknown as typeof request))
      .toThrow(/session\.open 无效 \(presetId\)/)
    const allow: import('../src/contract.ts').RuntimeOpenRequest = {
      ...request, permissionPolicy: { toolPolicy: 'approval-required', allowedTools: ['fixture.read'] },
    }
    expect(runtimeOpenRequestFingerprint({
      ...allow, permissionPolicy: { toolPolicy: 'approval-required', allowedTools: ['fixture.write'] },
    })).not.toBe(runtimeOpenRequestFingerprint(allow))
    expect(openRuntimeRequestSchema.safeParse({ ...request, openId: '   ' }).success).toBe(false)
  })
})

function runtimeEventSchemaSafeParse(value: unknown): boolean {
  try {
    parseRuntimeEvent(value)
    return true
  } catch {
    return false
  }
}
