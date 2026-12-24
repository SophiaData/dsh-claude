/**
 * NON-INSTALLABLE v1 proposal for a DSH session runtime provider.
 *
 * There is no Host integration yet. These schemas and interfaces are review
 * inputs for a future public Host contract, not an active preset or backend.
 * Only one reference preset is reserved by this proposal (Claude); the memory
 * fixture below is a test double and never launches a CLI.
 */
import { z } from 'zod'

export const RUNTIME_PROTOCOL_VERSION = 1 as const
export const PROPOSAL_RUNTIME_PRESET_ID = 'proposal-runtime-claude-v1' as const
export const PROPOSAL_SCHEMA_NAMESPACE = 'urn:sophiadata-ai:dsh-agent-runtime-proposal:v1' as const

const safeIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/)
const providerIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{2,127}$/)
const opaqueReferenceSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._~-]{0,255}$/)
const generationSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
const cursorSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const seqSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)
// String sizes use Unicode-code-point regex quantifiers rather than Zod .min/.max.
// Zod counts UTF-16 code units; JSON Schema minLength/maxLength count Unicode code
// points. Both sides reject or accept the same astral text with these patterns.
const workingDirectorySchema = z.string().regex(/^[^\u0000-\u001f\u007f]{1,32768}$/u)
const promptSchema = z.string().regex(
  /^(?=[\s\S]*\S)[\s\S]{1,1000000}$/u,
  { message: '提示不能为空或只包含空白' },
)
const toolNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:/-]{0,127}$/u)
const textSummarySchema = z.string().regex(/^[\s\S]{0,8192}$/u)
const textChunkSchema = z.string().regex(/^[\s\S]{1,1000000}$/u)
const finalTextSchema = z.string().regex(/^[\s\S]{0,4000000}$/u)

export const runtimePermissionPolicySchema = z.discriminatedUnion('toolPolicy', [
  z.strictObject({ toolPolicy: z.literal('disabled') }),
  z.strictObject({
    toolPolicy: z.literal('approval-required'),
    allowedTools: z.array(toolNameSchema).min(1).max(64),
  }),
])

export const runtimeCapabilitiesSchema = z.strictObject({
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.literal('runtime.capabilities'),
  providerId: providerIdSchema,
  presetIds: z.array(z.literal(PROPOSAL_RUNTIME_PRESET_ID)).min(1).max(1),
  features: z.strictObject({
    /** v1 requires both; a provider that cannot cancel or resume is not v1 conformant. */
    resume: z.literal(true),
    cancel: z.literal(true),
    toolApproval: z.boolean(),
  }),
  limits: z.strictObject({
    maxPromptChars: z.number().int().min(1).max(1_000_000),
  }),
})

export const runtimeBindingSchema = z.strictObject({
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.literal('runtime.binding'),
  providerId: providerIdSchema,
  presetId: z.literal(PROPOSAL_RUNTIME_PRESET_ID),
  bindingId: safeIdSchema,
  sessionId: safeIdSchema,
  generation: generationSchema,
  /** Opaque provider-owned lookup reference, never a credential or bearer token. */
  resumeRef: opaqueReferenceSchema,
  workingDirectory: workingDirectorySchema,
  permissionPolicy: runtimePermissionPolicySchema,
  /** Lowest cursor accepted by observe(afterCursor). 0 means full replay is retained. */
  minCursor: cursorSchema,
  /** Last event sequence that already existed when this binding was issued. */
  headCursor: cursorSchema,
})

export const openRuntimeRequestSchema = z.strictObject({
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.literal('session.open'),
  /** Stable request ID: retrying a lost open reply returns the original binding. */
  openId: safeIdSchema,
  presetId: z.literal(PROPOSAL_RUNTIME_PRESET_ID),
  sessionId: safeIdSchema,
  workingDirectory: workingDirectorySchema,
  permissionPolicy: runtimePermissionPolicySchema,
})

export const resumeRuntimeRequestSchema = z.strictObject({
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.literal('session.resume'),
  presetId: z.literal(PROPOSAL_RUNTIME_PRESET_ID),
  sessionId: safeIdSchema,
  workingDirectory: workingDirectorySchema,
  permissionPolicy: runtimePermissionPolicySchema,
  resumeRef: opaqueReferenceSchema,
  /** Compare-and-set: exactly one of two resumers holding the same old generation can win. */
  expectedGeneration: generationSchema,
})

const commandBaseFields = {
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  commandId: safeIdSchema,
  sessionId: safeIdSchema,
  generation: generationSchema,
}

export const runtimeSubmitCommandSchema = z.strictObject({
  ...commandBaseFields,
  kind: z.literal('command.submit'),
  prompt: promptSchema,
})

export const runtimeApprovalDecisionCommandSchema = z.strictObject({
  ...commandBaseFields,
  kind: z.literal('command.approval-decide'),
  /** The actual turn that owns the pending approval, not just its generation. */
  turnId: safeIdSchema,
  approvalId: safeIdSchema,
  decision: z.enum(['approve', 'deny']),
})

/** Acknowledges a cancellation request; it does not prove quiescence. */
export const runtimeCancelCommandSchema = z.strictObject({
  ...commandBaseFields,
  kind: z.literal('command.cancel'),
})

/** Complete only after the runtime confirms quiescence and revokes this generation. */
export const runtimeReleaseCommandSchema = z.strictObject({
  ...commandBaseFields,
  kind: z.literal('command.release'),
})

export const runtimeCommandSchema = z.discriminatedUnion('kind', [
  runtimeSubmitCommandSchema,
  runtimeApprovalDecisionCommandSchema,
  runtimeCancelCommandSchema,
  runtimeReleaseCommandSchema,
])

export const runtimeRejectCodeSchema = z.enum([
  'invalid-message',
  'wrong-session',
  'stale-generation',
  'session-exists',
  'session-not-found',
  'resume-mismatch',
  'command-id-reused',
  'open-id-reused',
  'permission-denied',
  'turn-active',
  'no-active-turn',
  'cancellation-pending',
  'approval-not-found',
  'approval-already-resolved',
  'not-quiescent',
  'unresolved-outcome',
  'cursor-too-old',
  'cursor-after-head',
])

const receiptBaseFields = {
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  kind: z.enum(['command.submit', 'command.approval-decide', 'command.cancel', 'command.release']),
  commandId: safeIdSchema,
  sessionId: safeIdSchema,
  generation: generationSchema,
  /**
   * Exclusive observation cursor for this command. Call
   * observe(receipt.cursor) to replay every event this command produced or
   * replayed; none of its effects may have seq <= this value. An idempotent
   * retry returns the original cursor.
   */
  cursor: cursorSchema,
}

export const runtimeReceiptSchema = z.discriminatedUnion('status', [
  z.strictObject({
    ...receiptBaseFields,
    status: z.literal('accepted'),
    /** Present for submit, and for approval decisions tied to its turn. */
    turnId: safeIdSchema.optional(),
  }),
  z.strictObject({
    ...receiptBaseFields,
    status: z.literal('completed'),
  }),
  z.strictObject({
    ...receiptBaseFields,
    status: z.literal('rejected'),
    code: runtimeRejectCodeSchema,
  }),
  z.strictObject({
    ...receiptBaseFields,
    status: z.literal('outcome-unknown'),
    reason: z.enum(['acceptance-unknown', 'completion-unknown']),
  }),
])

const eventBaseFields = {
  protocolVersion: z.literal(RUNTIME_PROTOCOL_VERSION),
  seq: seqSchema,
  sessionId: safeIdSchema,
  /** The lease generation that emitted this event; historical events keep their old value. */
  generation: generationSchema,
}

const eventSchemas = [
  z.strictObject({
    ...eventBaseFields, kind: z.literal('turn.started'), turnId: safeIdSchema, submitCommandId: safeIdSchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('text.delta'), turnId: safeIdSchema, delta: textChunkSchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('text.completed'), turnId: safeIdSchema, text: finalTextSchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('tool.started'), turnId: safeIdSchema,
    toolCallId: safeIdSchema, toolName: toolNameSchema, summary: textSummarySchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('tool.completed'), turnId: safeIdSchema, toolCallId: safeIdSchema,
    outcome: z.enum(['completed', 'failed', 'denied', 'cancelled', 'outcome-unknown']),
    summary: textSummarySchema.optional(),
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('approval.requested'), turnId: safeIdSchema,
    approvalId: safeIdSchema, toolCallId: safeIdSchema, toolName: toolNameSchema, summary: textSummarySchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('approval.resolved'), turnId: safeIdSchema, approvalId: safeIdSchema,
    decision: z.enum(['approved', 'denied', 'expired', 'cancelled']), decisionCommandId: safeIdSchema.optional(),
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('cancel.observed'), turnId: safeIdSchema, cancelCommandId: safeIdSchema,
  }),
  z.strictObject({
    ...eventBaseFields, kind: z.literal('turn.finished'), turnId: safeIdSchema,
    outcome: z.enum(['completed', 'failed', 'cancelled', 'outcome-unknown']),
  }),
  /** The only proof that no turn or tool is still active under this generation. */
  z.strictObject({ ...eventBaseFields, kind: z.literal('session.quiescent') }),
] as const

export const runtimeEventSchema = z.discriminatedUnion('kind', eventSchemas)

export type RuntimePermissionPolicy = z.infer<typeof runtimePermissionPolicySchema>
export type RuntimeCapabilities = z.infer<typeof runtimeCapabilitiesSchema>
export type RuntimeBinding = z.infer<typeof runtimeBindingSchema>
export type RuntimeOpenRequest = z.infer<typeof openRuntimeRequestSchema>
export type RuntimeResumeRequest = z.infer<typeof resumeRuntimeRequestSchema>
export type RuntimeCommand = z.infer<typeof runtimeCommandSchema>
export type RuntimeSubmitCommand = z.infer<typeof runtimeSubmitCommandSchema>
export type RuntimeApprovalDecisionCommand = z.infer<typeof runtimeApprovalDecisionCommandSchema>
export type RuntimeCancelCommand = z.infer<typeof runtimeCancelCommandSchema>
export type RuntimeReleaseCommand = z.infer<typeof runtimeReleaseCommandSchema>
export type RuntimeCommandReceipt = z.infer<typeof runtimeReceiptSchema>
export type RuntimeEvent = z.infer<typeof runtimeEventSchema>
export type RuntimeRejectCode = z.infer<typeof runtimeRejectCodeSchema>

/**
 * Design boundary a future Host adapter may target. This interface is not
 * imported by any DSH component, production export or UI in this package.
 * Implementations own their real runtime/process; this package supplies only
 * the proposed wire shapes and validation/conformance helpers.
 */
export interface RuntimeDoor {
  readonly binding: RuntimeBinding
  submit(command: RuntimeSubmitCommand): Promise<RuntimeCommandReceipt>
  decideApproval(command: RuntimeApprovalDecisionCommand): Promise<RuntimeCommandReceipt>
  cancel(command: RuntimeCancelCommand): Promise<RuntimeCommandReceipt>
  release(command: RuntimeReleaseCommand): Promise<RuntimeCommandReceipt>
  /**
   * Replays events with seq > afterCursor in order and then follows the live
   * session. Cursors are per session and survive resume. Observation remains
   * read-only after release/resume; it never restores write authority.
   * Throws synchronously with code cursor-after-head when afterCursor is
   * greater than the session's head cursor at the time observe() is called.
   */
  observe(afterCursor: number): AsyncIterable<RuntimeEvent>
}

export interface RuntimeProvider {
  readonly protocolVersion: typeof RUNTIME_PROTOCOL_VERSION
  getCapabilities(): Promise<RuntimeCapabilities>
  open(request: RuntimeOpenRequest): Promise<RuntimeDoor>
  resume(request: RuntimeResumeRequest): Promise<RuntimeDoor>
}

/** Typed rejection for open/resume and malformed boundary calls; command-level outcomes use receipts. */
export class RuntimeRequestError extends Error {
  readonly code: RuntimeRejectCode

  constructor(code: RuntimeRejectCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RuntimeRequestError'
    this.code = code
  }
}

export function isRuntimeRequestError(error: unknown): error is RuntimeRequestError {
  return error instanceof RuntimeRequestError
}

function parse<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]
    const where = issue?.path.length ? ` (${issue.path.join('.')})` : ''
    throw new RuntimeRequestError('invalid-message', `${label} 无效${where}: ${issue?.message ?? '未知错误'}`)
  }
  return result.data
}

export const parseRuntimeCapabilities = (value: unknown): RuntimeCapabilities => parse(runtimeCapabilitiesSchema, value, 'runtime.capabilities')
export const parseRuntimeBinding = (value: unknown): RuntimeBinding => parse(runtimeBindingSchema, value, 'runtime.binding')
export const parseRuntimeCommand = (value: unknown): RuntimeCommand => parse(runtimeCommandSchema, value, 'runtime.command')
export const parseRuntimeReceipt = (value: unknown): RuntimeCommandReceipt => parse(runtimeReceiptSchema, value, 'runtime.receipt')
export const parseRuntimeEvent = (value: unknown): RuntimeEvent => parse(runtimeEventSchema, value, 'runtime.event')
export const parseOpenRuntimeRequest = (value: unknown): RuntimeOpenRequest => parse(openRuntimeRequestSchema, value, 'session.open')
export const parseResumeRuntimeRequest = (value: unknown): RuntimeResumeRequest => parse(resumeRuntimeRequestSchema, value, 'session.resume')

/**
 * Providers key command idempotency by this value, not by JSON property order.
 * A commandId reused with a different fingerprint is rejected with no effect.
 */
export function runtimeCommandFingerprint(value: RuntimeCommand): string {
  const command = parseRuntimeCommand(value)
  switch (command.kind) {
    case 'command.submit':
      return JSON.stringify([command.kind, command.protocolVersion, command.commandId, command.sessionId,
        command.generation, command.prompt])
    case 'command.approval-decide':
      return JSON.stringify([command.kind, command.protocolVersion, command.commandId, command.sessionId,
        command.generation, command.turnId, command.approvalId, command.decision])
    case 'command.cancel':
    case 'command.release':
      return JSON.stringify([command.kind, command.protocolVersion, command.commandId, command.sessionId,
        command.generation])
  }
}

/**
 * Stable identity check for an open retry. Property order does not matter,
 * while a changed id, preset, session, directory or policy does. An open ID is
 * never a lease: replaying it returns the original binding, not fresh authority.
 */
export function runtimeOpenRequestFingerprint(value: RuntimeOpenRequest): string {
  const request = parseOpenRuntimeRequest(value)
  const policy = request.permissionPolicy.toolPolicy === 'disabled'
    ? ['disabled']
    : ['approval-required', request.permissionPolicy.allowedTools]
  return JSON.stringify([request.kind, request.protocolVersion, request.openId, request.presetId,
    request.sessionId, request.workingDirectory, policy])
}

/** Structural equality for permission policies used when a session is resumed. */
export function samePermissionPolicy(left: RuntimePermissionPolicy, right: RuntimePermissionPolicy): boolean {
  if (left.toolPolicy !== right.toolPolicy) return false
  if (left.toolPolicy === 'disabled' || right.toolPolicy === 'disabled') return true
  return left.allowedTools.length === right.allowedTools.length
    && left.allowedTools.every((tool, index) => right.allowedTools[index] === tool)
}
