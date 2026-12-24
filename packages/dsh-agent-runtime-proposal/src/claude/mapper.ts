/**
 * Pure Claude message mapping for the internal M2 slice. No I/O, clock, SDK
 * execution or subprocess import. The mapper never stores tool input or tool
 * result content, never turns an assistant `tool_use` into execution evidence,
 * and treats a text stream / final result mismatch as outcome-unknown.
 */
import type {
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { RuntimePermissionPolicy } from '../contract.ts'
import type { ClaudeEvent } from './port.ts'

export type ClaudeToolPolicyDecision =
  | { readonly allowed: true; readonly reason: 'approval-required-listed' }
  | { readonly allowed: false; readonly reason: 'tools-disabled' | 'tool-not-allowlisted' }

/**
 * Decide whether the runtime may even ASK for a tool. `allowed: true` still
 * requires a matching Host approval; it never auto-approves tool execution.
 */
export function evaluateClaudeToolRequest(
  policy: RuntimePermissionPolicy, toolName: string,
): ClaudeToolPolicyDecision {
  if (policy.toolPolicy === 'disabled') return { allowed: false, reason: 'tools-disabled' }
  if (!policy.allowedTools.includes(toolName)) return { allowed: false, reason: 'tool-not-allowlisted' }
  return { allowed: true, reason: 'approval-required-listed' }
}

export interface ClaudeSessionInit {
  readonly sessionId: string
  readonly cwd: string
}

/** Only an SDK system/init frame establishes the external session identity. */
export function readClaudeSessionInit(message: SDKMessage): ClaudeSessionInit | null {
  if (message.type !== 'system' || message.subtype !== 'init') return null
  if (message.session_id.length === 0 || message.cwd.length === 0) return null
  return { sessionId: message.session_id, cwd: message.cwd }
}

export interface ClaudeToolResultObservation {
  readonly toolUseId: string
  readonly isError: boolean
}

/** Tool result content is intentionally discarded; only id and success/error survive. */
export function readClaudeToolResults(message: SDKMessage): ClaudeToolResultObservation[] {
  if (message.type !== 'user') return []
  const content = message.message.content
  if (typeof content === 'string') return []
  const results: ClaudeToolResultObservation[] = []
  for (const block of content) {
    if (block.type === 'tool_result') {
      results.push({ toolUseId: block.tool_use_id, isError: block.is_error === true })
    }
  }
  return results
}

/**
 * Redact known configured secret values and common credential-shaped text
 * before an event can leave the adapter. Tests use only obvious fake values.
 */
export class ClaudeRedactor {
  readonly holdback: number
  readonly #secrets: readonly string[]

  constructor(secrets: readonly string[] = []) {
    this.#secrets = [...new Set(secrets.filter(secret => secret.length > 0))]
      .sort((left, right) => right.length - left.length)
    // Small bounded lookbehind: markers are at most "refresh_token:"-sized,
    // and configured values need enough tail withheld to avoid partial leaks.
    this.holdback = Math.max(32, ...this.#secrets.map(secret => secret.length * 2))
  }

  redact(text: string): string {
    let result = text
    for (const secret of this.#secrets) result = result.split(secret).join('[REDACTED]')
    return result
      // Do not require a leading word boundary: streamed chunks can put a
      // credential directly after a word character without a separator.
      .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
      .replace(/sk-(?:ant-)?[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED]')
  }
}

/**
 * One turn's pure message mapper. Emits streamed text deltas once; ignores the
 * duplicate complete assistant text and duplicate result text. If a turn had
 * no streamed text, a successful result text is emitted once. After a result,
 * every late duplicate/out-of-order frame is ignored.
 */
export class ClaudeMessageMapper {
  readonly #generation: number
  readonly #turnId: string
  readonly #redactor: ClaudeRedactor
  readonly #seenPartials = new Set<string>()
  #rawStreamed = ''
  #emittedRedacted = ''
  #finished = false
  #redactionDiverged = false

  constructor(generation: number, turnId: string, redactor: ClaudeRedactor = new ClaudeRedactor()) {
    this.#generation = generation
    this.#turnId = turnId
    this.#redactor = redactor
  }

  get finished(): boolean { return this.#finished }

  map(message: SDKMessage): ClaudeEvent[] {
    if (this.#finished) return []
    if (message.type === 'stream_event') return this.#mapPartial(message)
    if (message.type === 'result') return this.#mapResult(message)
    // `assistant` complete text is intentionally not emitted live: the SDK
    // repeats streamed text there and again in result.result. `tool_use`
    // blocks are not execution evidence; only canUseTool requests are.
    return []
  }

  #mapPartial(message: SDKPartialAssistantMessage): ClaudeEvent[] {
    if (this.#seenPartials.has(message.uuid)) return []
    this.#seenPartials.add(message.uuid)
    if (message.parent_tool_use_id !== null) return []
    const event = message.event
    if (event.type !== 'content_block_delta') return []
    const delta = event.delta
    if (delta.type !== 'text_delta' || delta.text.length === 0) return []
    this.#rawStreamed += delta.text
    return this.#flushAvailable(false)
  }

  #flushAvailable(force: boolean): ClaudeEvent[] {
    if (this.#redactionDiverged) return []
    const redacted = this.#redactor.redact(this.#rawStreamed)
    if (!redacted.startsWith(this.#emittedRedacted)) {
      this.#redactionDiverged = true
      return []
    }
    const safeEnd = force
      ? redacted.length
      : Math.max(this.#emittedRedacted.length, redacted.length - this.#redactor.holdback)
    if (safeEnd <= this.#emittedRedacted.length) return []
    const delta = redacted.slice(this.#emittedRedacted.length, safeEnd)
    this.#emittedRedacted = redacted.slice(0, safeEnd)
    if (delta.length === 0) return []
    return [{
      kind: 'text-delta', generation: this.#generation, turnId: this.#turnId, delta,
    }]
  }

  #finish(outcome: 'completed' | 'failed' | 'outcome-unknown'): ClaudeEvent {
    this.#finished = true
    return { kind: 'turn-finished', generation: this.#generation, turnId: this.#turnId, outcome }
  }

  #mapResult(message: SDKResultMessage): ClaudeEvent[] {
    if (message.subtype !== 'success') {
      const flushed = this.#flushAvailable(true)
      return [...flushed, this.#finish(this.#redactionDiverged ? 'outcome-unknown' : 'failed')]
    }
    if (message.is_error) {
      const flushed = this.#flushAvailable(true)
      return [...flushed, this.#finish(this.#redactionDiverged ? 'outcome-unknown' : 'failed')]
    }
    const finalText = message.result
    if (this.#rawStreamed.length === 0) {
      this.#rawStreamed = finalText
      const emitted = this.#flushAvailable(true)
      return [...emitted, this.#finish(this.#redactionDiverged ? 'outcome-unknown' : 'completed')]
    }
    if (!finalText.startsWith(this.#rawStreamed)) {
      // Already-emitted deltas cannot be retracted; do not pretend they are
      // the final text. Keep the buffered safe prefix flush if stable, but
      // never claim a completed response.
      const flushed = this.#flushAvailable(true)
      return [...flushed, this.#finish('outcome-unknown')]
    }
    this.#rawStreamed = finalText
    const emitted = this.#flushAvailable(true)
    return [...emitted, this.#finish(this.#redactionDiverged ? 'outcome-unknown' : 'completed')]
  }
}
