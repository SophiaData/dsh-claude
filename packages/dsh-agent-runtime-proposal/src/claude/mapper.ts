/**
 * Pure Claude message mapping for the internal M2 slice. No I/O, clock, SDK
 * execution or subprocess import. The mapper never stores tool input or tool
 * result content and never turns an assistant `tool_use` into execution
 * evidence. Text is reconciled per assistant message: only the final answer
 * segment must match `result.result`, while pre-tool text in earlier messages
 * is kept. A mismatch in the final segment is still outcome-unknown.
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

interface ClaudeTextSegment {
  raw: string
  emittedRedacted: string
}

/**
 * One turn's pure message mapper. Each assistant `message_start`/`message_stop`
 * strictly bounds its own text segment: text deltas before the first start,
 * after a stop, or between unclosed starts are ignored and latch a boundary
 * violation, so a success result can only finish as outcome-unknown. Streamed
 * text is emitted across all top-level assistant messages once. Only the last
 * text-bearing assistant message is reconciled with `result.result`, because
 * a tool-use turn commonly has pre-tool prose in an earlier message and the
 * final answer in the last message. Complete `assistant` frames are ignored
 * because they repeat streamed text. After a result all late frames are
 * ignored, including duplicate and out-of-order deltas.
 */
export class ClaudeMessageMapper {
  readonly #generation: number
  readonly #turnId: string
  readonly #redactor: ClaudeRedactor
  readonly #seenPartials = new Set<string>()
  #current: ClaudeTextSegment | null = null
  #lastTextSegment: ClaudeTextSegment | null = null
  #inMessage = false
  #boundaryViolated = false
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
    if (event.type === 'message_start') {
      if (this.#inMessage) {
        // A previous message never received message_stop: malformed ordering.
        this.#boundaryViolated = true
        const flushed = this.#flushCurrent()
        this.#inMessage = true
        return flushed
      }
      this.#inMessage = true
      return []
    }
    if (event.type === 'message_stop') {
      if (!this.#inMessage) this.#boundaryViolated = true
      const flushed = this.#flushCurrent()
      this.#inMessage = false
      return flushed
    }
    if (event.type !== 'content_block_delta') return []
    const delta = event.delta
    if (delta.type !== 'text_delta' || delta.text.length === 0) return []
    // Only deltas strictly inside one assistant message may become text.
    // Do not open an implicit segment for out-of-bound or orphan deltas; latch
    // the violation instead so a later success result cannot claim completion.
    if (!this.#inMessage) {
      this.#boundaryViolated = true
      return []
    }
    let segment = this.#current
    if (segment === null) {
      segment = { raw: '', emittedRedacted: '' }
      this.#current = segment
      this.#lastTextSegment = segment
    }
    segment.raw += delta.text
    return this.#flushAvailable(segment, false)
  }

  /** Flush and close the active segment, if any. Never drops its withheld tail. */
  #flushCurrent(): ClaudeEvent[] {
    const segment = this.#current
    if (segment === null) return []
    this.#current = null
    return this.#flushAvailable(segment, true)
  }

  #flushAvailable(segment: ClaudeTextSegment, force: boolean): ClaudeEvent[] {
    if (this.#redactionDiverged) return []
    const redacted = this.#redactor.redact(segment.raw)
    if (!redacted.startsWith(segment.emittedRedacted)) {
      this.#redactionDiverged = true
      return []
    }
    const safeEnd = force
      ? redacted.length
      : Math.max(segment.emittedRedacted.length, redacted.length - this.#redactor.holdback)
    if (safeEnd <= segment.emittedRedacted.length) return []
    const delta = redacted.slice(segment.emittedRedacted.length, safeEnd)
    segment.emittedRedacted = redacted.slice(0, safeEnd)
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
    // A result while a message is still open means its message_stop never
    // arrived; treat the stream as boundary-violating as well.
    if (this.#inMessage) this.#boundaryViolated = true
    const tail = this.#flushCurrent()
    this.#inMessage = false
    const anomalous = this.#redactionDiverged || this.#boundaryViolated
    if (message.subtype !== 'success' || message.is_error) {
      return [...tail, this.#finish(anomalous ? 'outcome-unknown' : 'failed')]
    }
    const finalText = message.result
    const last = this.#lastTextSegment
    if (last === null) {
      // No streamed text at all: surface the successful result exactly once.
      if (finalText.length > 0) {
        const segment: ClaudeTextSegment = { raw: finalText, emittedRedacted: '' }
        this.#lastTextSegment = segment
        tail.push(...this.#flushAvailable(segment, true))
      }
      return [...tail, this.#finish(
        this.#redactionDiverged || this.#boundaryViolated ? 'outcome-unknown' : 'completed')]
    }
    if (!finalText.startsWith(last.raw)) {
      // Already-emitted deltas cannot be retracted; do not pretend they are
      // the final answer. Earlier pre-tool segments are not compared here.
      return [...tail, this.#finish('outcome-unknown')]
    }
    if (finalText.length > last.raw.length) {
      // The result carries an unstreamed tail of the final assistant message.
      last.raw = finalText
      tail.push(...this.#flushAvailable(last, true))
    }
    return [...tail, this.#finish(
      this.#redactionDiverged || this.#boundaryViolated ? 'outcome-unknown' : 'completed')]
  }
}
