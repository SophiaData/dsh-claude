/**
 * TEST DOUBLE ONLY. This in-memory fixture simulates event ordering, approvals,
 * cursors and failure handling for the v1 proposal. It never launches a CLI,
 * imports DSH, exposes a Host route or counts as runtime integration evidence.
 */
import { randomUUID } from 'node:crypto'
import {
  PROPOSAL_RUNTIME_PRESET_ID,
  RUNTIME_PROTOCOL_VERSION,
  RuntimeRequestError,
  parseOpenRuntimeRequest,
  parseResumeRuntimeRequest,
  parseRuntimeCapabilities,
  parseRuntimeCommand,
  parseRuntimeEvent,
  parseRuntimeReceipt,
  runtimeBindingSchema,
  runtimeCommandFingerprint,
  runtimeOpenRequestFingerprint,
  runtimeReceiptSchema,
  samePermissionPolicy,
  type RuntimeApprovalDecisionCommand,
  type RuntimeBinding,
  type RuntimeCancelCommand,
  type RuntimeCapabilities,
  type RuntimeCommand,
  type RuntimeCommandReceipt,
  type RuntimeDoor,
  type RuntimeEvent,
  type RuntimeOpenRequest,
  type RuntimeProvider,
  type RuntimeReleaseCommand,
  type RuntimeResumeRequest,
  type RuntimeSubmitCommand,
} from './contract.ts'

export type MemoryTurnScenario =
  | { kind: 'complete'; text?: string }
  | { kind: 'hold'; partialText?: string }
  | {
    kind: 'approval'
    toolName: string
    summary: string
    /** Leave the tool running until completeHeldTool() or cancellation. */
    holdTool?: boolean
    approvedText?: string
    deniedText?: string
  }

export interface MemoryRuntimeFixtureOptions {
  defaultText?: string
  /** Scenario selected by the exact submitted prompt; unlisted prompts complete with defaultText. */
  scenarios?: Readonly<Record<string, MemoryTurnScenario>>
}

type TurnPhase = 'starting' | 'generating' | 'holding' | 'awaiting-approval' | 'approved' | 'denied'
  | 'tool-running' | 'finished'

interface MemoryTurn {
  turnId: string
  submitCommandId: string
  generation: number
  scenario: MemoryTurnScenario
  phase: TurnPhase
  status: 'active' | 'finished'
  approvalId: string | null
  toolCallId: string | null
}

interface MemoryApproval {
  approvalId: string
  turnId: string
  toolCallId: string
  toolName: string
  resolution: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled'
}

interface StoredCommand {
  fingerprint: string
  receipt: RuntimeCommandReceipt
}

interface StoredOpen {
  fingerprint: string
  binding: RuntimeBinding
}

interface MemorySession {
  readonly sessionId: string
  readonly providerId: string
  readonly presetId: typeof PROPOSAL_RUNTIME_PRESET_ID
  readonly workingDirectory: string
  readonly permissionPolicy: RuntimeOpenRequest['permissionPolicy']
  readonly resumeRef: string
  generation: number
  leased: boolean
  events: RuntimeEvent[]
  commands: Map<string, StoredCommand>
  approvals: Map<string, MemoryApproval>
  activeTurn: MemoryTurn | null
  unresolvedUnknownCommandId: string | null
  waiters: Set<() => void>
}

const DEFAULT_TEXT = 'Memory fixture acknowledged the prompt.'
const DEFAULT_HOLD_TEXT = 'Memory fixture is still running; awaiting cancellation.'
const DEFAULT_APPROVED_TEXT = 'Memory fixture completed the approved tool.'
const DEFAULT_DENIED_TEXT = 'Host denied the tool request; the tool was not executed.'

/** An independent in-memory protocol fixture. Not a production RuntimeProvider implementation. */
export class MemoryRuntimeFixture implements RuntimeProvider {
  readonly protocolVersion = RUNTIME_PROTOCOL_VERSION
  readonly providerId = 'proposal.memory-fixture.v1'
  readonly #sessions = new Map<string, MemorySession>()
  readonly #opens = new Map<string, StoredOpen>()
  readonly #options: MemoryRuntimeFixtureOptions
  #ambiguousNextSubmit = false

  constructor(options: MemoryRuntimeFixtureOptions = {}) {
    this.#options = options
  }

  async getCapabilities(): Promise<RuntimeCapabilities> {
    return parseRuntimeCapabilities({
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      kind: 'runtime.capabilities',
      providerId: this.providerId,
      presetIds: [PROPOSAL_RUNTIME_PRESET_ID],
      features: { resume: true, cancel: true, toolApproval: true },
      limits: { maxPromptChars: 1_000_000 },
    })
  }

  async open(request: RuntimeOpenRequest): Promise<RuntimeDoor> {
    const parsed = parseOpenRuntimeRequest(request)
    const fingerprint = runtimeOpenRequestFingerprint(parsed)
    const previous = this.#opens.get(parsed.openId)
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        throw new RuntimeRequestError('open-id-reused', `openId ${parsed.openId} 已用于不同的打开请求`)
      }
      // Replaying the original reply is not a fresh lease and does not advance
      // the generation, even if the session was resumed or released meanwhile.
      return this.#makeDoor(this.#requireSession(previous.binding.sessionId), previous.binding)
    }
    if (this.#sessions.has(parsed.sessionId)) {
      throw new RuntimeRequestError('session-exists', `会话 ${parsed.sessionId} 已由本测试夹具创建`)
    }
    const session: MemorySession = {
      sessionId: parsed.sessionId,
      providerId: this.providerId,
      presetId: parsed.presetId,
      workingDirectory: parsed.workingDirectory,
      permissionPolicy: parsed.permissionPolicy,
      resumeRef: `rr-${randomUUID()}`,
      generation: 1,
      leased: true,
      events: [],
      commands: new Map(),
      approvals: new Map(),
      activeTurn: null,
      unresolvedUnknownCommandId: null,
      waiters: new Set(),
    }
    this.#sessions.set(session.sessionId, session)
    const binding = this.#newBinding(session)
    this.#opens.set(parsed.openId, { fingerprint, binding })
    return this.#makeDoor(session, binding)
  }

  async resume(request: RuntimeResumeRequest): Promise<RuntimeDoor> {
    const parsed = parseResumeRuntimeRequest(request)
    const session = this.#sessions.get(parsed.sessionId)
    if (!session) throw new RuntimeRequestError('session-not-found', `会话 ${parsed.sessionId} 不存在`)
    if (parsed.resumeRef !== session.resumeRef || parsed.workingDirectory !== session.workingDirectory
      || !samePermissionPolicy(parsed.permissionPolicy, session.permissionPolicy)) {
      throw new RuntimeRequestError('resume-mismatch', '恢复引用、工作目录或权限策略与原绑定不一致')
    }
    if (parsed.expectedGeneration !== session.generation) {
      throw new RuntimeRequestError('stale-generation', '恢复绑定的旧实例代次已失效')
    }
    const oldGeneration = session.generation
    if (session.activeTurn) {
      this.#markInterruptedByResume(session, session.activeTurn, oldGeneration)
      session.activeTurn = null
    }
    session.generation = oldGeneration + 1
    session.leased = true
    return this.#makeDoor(session)
  }

  /** Test controls below are intentionally absent from RuntimeProvider. */

  /** Make the next fresh submit reply outcome-unknown without starting a turn. */
  armAmbiguousNextSubmit(): void {
    this.#ambiguousNextSubmit = true
  }

  /** Complete a tool started with an approval scenario configured with holdTool: true. */
  completeHeldTool(sessionId: string): void {
    const session = this.#requireSession(sessionId)
    const turn = session.activeTurn
    if (!turn || turn.phase !== 'tool-running' || turn.scenario.kind !== 'approval') {
      throw new Error('该会话没有等待完成的夹具工具')
    }
    this.#completeTool(session, turn)
  }

  /** End a pending approval by timeout without executing the requested tool. */
  expireApproval(sessionId: string, approvalId: string): void {
    const session = this.#requireSession(sessionId)
    const turn = session.activeTurn
    const approval = session.approvals.get(approvalId)
    if (!turn || turn.phase !== 'awaiting-approval' || turn.approvalId !== approvalId || approval?.resolution !== 'pending') {
      throw new Error('该审批不在待处理状态')
    }
    approval.resolution = 'expired'
    turn.phase = 'finished'
    this.#append(session, turn.generation, {
      kind: 'approval.resolved', turnId: turn.turnId, approvalId, decision: 'expired',
    })
    this.#append(session, turn.generation, {
      kind: 'tool.completed', turnId: turn.turnId, toolCallId: approval.toolCallId,
      outcome: 'denied', summary: 'Approval expired; the tool was not started.',
    })
    this.#finishTurn(session, turn, 'failed')
  }

  #requireSession(sessionId: string): MemorySession {
    const session = this.#sessions.get(sessionId)
    if (!session) throw new RuntimeRequestError('session-not-found', `会话 ${sessionId} 不存在`)
    return session
  }

  #newBinding(session: MemorySession): RuntimeBinding {
    return runtimeBindingSchema.parse({
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      kind: 'runtime.binding',
      providerId: this.providerId,
      presetId: PROPOSAL_RUNTIME_PRESET_ID,
      bindingId: `binding-${randomUUID()}`,
      sessionId: session.sessionId,
      generation: session.generation,
      resumeRef: session.resumeRef,
      workingDirectory: session.workingDirectory,
      permissionPolicy: session.permissionPolicy,
      minCursor: 0,
      headCursor: session.events.length,
    })
  }

  #scenarioAllowed(policy: RuntimeOpenRequest['permissionPolicy'], scenario: MemoryTurnScenario): boolean {
    return scenario.kind !== 'approval'
      || policy.toolPolicy === 'approval-required' && policy.allowedTools.includes(scenario.toolName)
  }

  #makeDoor(session: MemorySession, retainedBinding?: RuntimeBinding): RuntimeDoor {
    const binding = retainedBinding ?? this.#newBinding(session)
    const dispatch = async (input: RuntimeCommand, expected: RuntimeCommand['kind']): Promise<RuntimeCommandReceipt> => {
      const command = parseRuntimeCommand(input)
      if (command.kind !== expected) {
        throw new RuntimeRequestError('invalid-message', `此 RuntimeDoor 操作只接受 ${expected}`)
      }
      if (command.sessionId !== binding.sessionId) {
        throw new RuntimeRequestError('wrong-session', '命令的会话与此 RuntimeDoor 的绑定不一致')
      }
      return this.#processCommand(binding, command)
    }
    return {
      get binding() { return structuredClone(binding) },
      submit: (command: RuntimeSubmitCommand) => dispatch(command, 'command.submit'),
      decideApproval: (command: RuntimeApprovalDecisionCommand) => dispatch(command, 'command.approval-decide'),
      cancel: (command: RuntimeCancelCommand) => dispatch(command, 'command.cancel'),
      release: (command: RuntimeReleaseCommand) => dispatch(command, 'command.release'),
      observe: (afterCursor: number) => this.#observe(binding, afterCursor),
    }
  }

  #processCommand(binding: RuntimeBinding, command: RuntimeCommand): RuntimeCommandReceipt {
    const session = this.#requireSession(binding.sessionId)
    const fingerprint = runtimeCommandFingerprint(command)
    const previous = session.commands.get(command.commandId)
    if (previous) {
      if (previous.fingerprint === fingerprint) return structuredClone(previous.receipt)
      return runtimeReceiptSchema.parse({
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        kind: command.kind,
        commandId: command.commandId,
        sessionId: command.sessionId,
        generation: command.generation,
        cursor: session.events.length,
        status: 'rejected',
        code: 'command-id-reused',
      })
    }
    const reject = (code: Extract<RuntimeCommandReceipt, { status: 'rejected' }>['code']) =>
      this.#storeReceipt(session, command, fingerprint, {
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        kind: command.kind,
        commandId: command.commandId,
        sessionId: command.sessionId,
        generation: command.generation,
        cursor: session.events.length,
        status: 'rejected',
        code,
      })
    if (command.generation !== session.generation || command.generation !== binding.generation || !session.leased) {
      return reject('stale-generation')
    }
    if (session.unresolvedUnknownCommandId !== null) return reject('unresolved-outcome')

    switch (command.kind) {
      case 'command.submit': {
        if (session.activeTurn) return reject('turn-active')
        const cursor = session.events.length
        const scenario: MemoryTurnScenario = structuredClone(this.#scenarioFor(command.prompt))
        if (!this.#scenarioAllowed(session.permissionPolicy, scenario)) return reject('permission-denied')
        if (this.#ambiguousNextSubmit) {
          this.#ambiguousNextSubmit = false
          session.unresolvedUnknownCommandId = command.commandId
          const receipt = parseRuntimeReceipt({
            protocolVersion: RUNTIME_PROTOCOL_VERSION,
            kind: command.kind,
            commandId: command.commandId,
            sessionId: command.sessionId,
            generation: command.generation,
            cursor,
            status: 'outcome-unknown',
            reason: 'acceptance-unknown',
          })
          session.commands.set(command.commandId, { fingerprint, receipt })
          return structuredClone(receipt)
        }
        const turn: MemoryTurn = {
          turnId: `turn-${randomUUID()}`,
          submitCommandId: command.commandId,
          generation: session.generation,
          scenario,
          phase: 'starting',
          status: 'active',
          approvalId: null,
          toolCallId: null,
        }
        session.activeTurn = turn
        this.#append(session, turn.generation, {
          kind: 'turn.started', turnId: turn.turnId, submitCommandId: command.commandId,
        })
        const receipt = this.#storeReceipt(session, command, fingerprint, {
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          kind: command.kind,
          commandId: command.commandId,
          sessionId: command.sessionId,
          generation: command.generation,
          cursor,
          status: 'accepted',
          turnId: turn.turnId,
        })
        queueMicrotask(() => this.#advance(session, turn))
        return receipt
      }
      case 'command.approval-decide': {
        const turn = session.activeTurn
        const approval = session.approvals.get(command.approvalId)
        if (!approval || approval.turnId !== command.turnId) return reject('approval-not-found')
        if (approval.resolution !== 'pending') return reject('approval-already-resolved')
        if (!turn || turn.turnId !== command.turnId || turn.phase !== 'awaiting-approval'
          || turn.approvalId !== command.approvalId) {
          return reject('approval-not-found')
        }
        const cursor = session.events.length
        const receipt = this.#storeReceipt(session, command, fingerprint, {
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          kind: command.kind,
          commandId: command.commandId,
          sessionId: command.sessionId,
          generation: command.generation,
          cursor,
          status: 'accepted',
          turnId: turn.turnId,
        })
        if (command.decision === 'approve') {
          approval.resolution = 'approved'
          turn.phase = 'approved'
          this.#append(session, turn.generation, {
            kind: 'approval.resolved', turnId: turn.turnId, approvalId: approval.approvalId,
            decision: 'approved', decisionCommandId: command.commandId,
          })
          queueMicrotask(() => this.#runTool(session, turn))
        } else {
          approval.resolution = 'denied'
          turn.phase = 'denied'
          this.#append(session, turn.generation, {
            kind: 'approval.resolved', turnId: turn.turnId, approvalId: approval.approvalId,
            decision: 'denied', decisionCommandId: command.commandId,
          })
          queueMicrotask(() => this.#finishDenied(session, turn))
        }
        return receipt
      }
      case 'command.cancel': {
        const turn = session.activeTurn
        if (!turn) return reject('no-active-turn')
        const cursor = session.events.length
        const receipt = this.#storeReceipt(session, command, fingerprint, {
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          kind: command.kind,
          commandId: command.commandId,
          sessionId: command.sessionId,
          generation: command.generation,
          cursor,
          status: 'accepted',
        })
        this.#append(session, turn.generation, {
          kind: 'cancel.observed', turnId: turn.turnId, cancelCommandId: command.commandId,
        })
        if (turn.phase === 'awaiting-approval' && turn.approvalId) {
          const approval = session.approvals.get(turn.approvalId)
          if (approval?.resolution === 'pending') {
            approval.resolution = 'cancelled'
            this.#append(session, turn.generation, {
              kind: 'approval.resolved', turnId: turn.turnId, approvalId: approval.approvalId,
              decision: 'cancelled',
            })
            this.#append(session, turn.generation, {
              kind: 'tool.completed', turnId: turn.turnId, toolCallId: approval.toolCallId,
              outcome: 'cancelled', summary: 'Cancelled before tool execution.',
            })
          }
        } else if (turn.phase === 'tool-running' && turn.toolCallId) {
          this.#append(session, turn.generation, {
            kind: 'tool.completed', turnId: turn.turnId, toolCallId: turn.toolCallId,
            outcome: 'cancelled', summary: 'Cancellation stopped the running fixture tool.',
          })
        }
        this.#finishTurn(session, turn, 'cancelled')
        return receipt
      }
      case 'command.release': {
        if (session.activeTurn) return reject('not-quiescent')
        session.leased = false
        return this.#storeReceipt(session, command, fingerprint, {
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          kind: command.kind,
          commandId: command.commandId,
          sessionId: command.sessionId,
          generation: command.generation,
          cursor: session.events.length,
          status: 'completed',
        })
      }
    }
  }

  #scenarioFor(prompt: string): MemoryTurnScenario {
    return this.#options.scenarios?.[prompt] ?? { kind: 'complete' }
  }

  #advance(session: MemorySession, turn: MemoryTurn): void {
    if (!this.#isActive(session, turn)) return
    switch (turn.scenario.kind) {
      case 'complete':
        this.#emitText(session, turn, turn.scenario.text ?? this.#options.defaultText ?? DEFAULT_TEXT)
        this.#finishTurn(session, turn, 'completed')
        return
      case 'hold':
        turn.phase = 'holding'
        this.#append(session, turn.generation, {
          kind: 'text.delta', turnId: turn.turnId,
          delta: turn.scenario.partialText ?? DEFAULT_HOLD_TEXT,
        })
        return
      case 'approval': {
        if (!this.#scenarioAllowed(session.permissionPolicy, turn.scenario)) {
          this.#finishTurn(session, turn, 'failed')
          return
        }
        const approvalId = `approval-${randomUUID()}`
        const toolCallId = `tool-${randomUUID()}`
        turn.phase = 'awaiting-approval'
        turn.approvalId = approvalId
        turn.toolCallId = toolCallId
        session.approvals.set(approvalId, {
          approvalId, turnId: turn.turnId, toolCallId,
          toolName: turn.scenario.toolName, resolution: 'pending',
        })
        this.#append(session, turn.generation, {
          kind: 'approval.requested', turnId: turn.turnId, approvalId, toolCallId,
          toolName: turn.scenario.toolName, summary: turn.scenario.summary,
        })
        return
      }
    }
  }

  #runTool(session: MemorySession, turn: MemoryTurn): void {
    if (!this.#isActive(session, turn) || turn.phase !== 'approved' || turn.scenario.kind !== 'approval') return
    if (!turn.toolCallId) throw new Error('批准的工具缺少调用标识')
    if (!this.#scenarioAllowed(session.permissionPolicy, turn.scenario)) {
      this.#append(session, turn.generation, {
        kind: 'tool.completed', turnId: turn.turnId, toolCallId: turn.toolCallId,
        outcome: 'denied', summary: 'Permission policy does not allow this tool; it was not started.',
      })
      this.#finishTurn(session, turn, 'failed')
      return
    }
    turn.phase = 'tool-running'
    this.#append(session, turn.generation, {
      kind: 'tool.started', turnId: turn.turnId, toolCallId: turn.toolCallId,
      toolName: turn.scenario.toolName, summary: turn.scenario.summary,
    })
    if (turn.scenario.holdTool === true) return
    this.#completeTool(session, turn)
  }

  #completeTool(session: MemorySession, turn: MemoryTurn): void {
    if (!this.#isActive(session, turn) || turn.phase !== 'tool-running'
      || turn.scenario.kind !== 'approval' || !turn.toolCallId) return
    this.#append(session, turn.generation, {
      kind: 'tool.completed', turnId: turn.turnId, toolCallId: turn.toolCallId,
      outcome: 'completed', summary: 'Fixture tool completed.',
    })
    this.#emitText(session, turn, turn.scenario.approvedText ?? DEFAULT_APPROVED_TEXT)
    this.#finishTurn(session, turn, 'completed')
  }

  #finishDenied(session: MemorySession, turn: MemoryTurn): void {
    if (!this.#isActive(session, turn) || turn.scenario.kind !== 'approval' || !turn.toolCallId) return
    this.#append(session, turn.generation, {
      kind: 'tool.completed', turnId: turn.turnId, toolCallId: turn.toolCallId,
      outcome: 'denied', summary: 'Host denied the tool request; no tool.started event is permitted.',
    })
    this.#emitText(session, turn, turn.scenario.deniedText ?? DEFAULT_DENIED_TEXT)
    this.#finishTurn(session, turn, 'completed')
  }

  #markInterruptedByResume(session: MemorySession, turn: MemoryTurn, generation: number): void {
    if (turn.phase === 'awaiting-approval' && turn.approvalId) {
      const approval = session.approvals.get(turn.approvalId)
      if (approval?.resolution === 'pending') {
        approval.resolution = 'cancelled'
        this.#append(session, generation, {
          kind: 'approval.resolved', turnId: turn.turnId, approvalId: approval.approvalId,
          decision: 'cancelled',
        })
      }
    }
    if (turn.phase === 'tool-running' && turn.toolCallId) {
      this.#append(session, generation, {
        kind: 'tool.completed', turnId: turn.turnId, toolCallId: turn.toolCallId,
        outcome: 'outcome-unknown', summary: 'Result unknown after the runtime was resumed and fenced.',
      })
    }
    turn.status = 'finished'
    turn.phase = 'finished'
    this.#append(session, generation, {
      kind: 'turn.finished', turnId: turn.turnId, outcome: 'outcome-unknown',
    })
    this.#append(session, generation, { kind: 'session.quiescent' })
  }

  #isActive(session: MemorySession, turn: MemoryTurn): boolean {
    return turn.status === 'active' && session.activeTurn === turn && session.generation === turn.generation
  }

  #emitText(session: MemorySession, turn: MemoryTurn, text: string): void {
    if (text.length > 0) {
      this.#append(session, turn.generation, {
        kind: 'text.delta', turnId: turn.turnId, delta: text,
      })
    }
    this.#append(session, turn.generation, {
      kind: 'text.completed', turnId: turn.turnId, text,
    })
  }

  #finishTurn(session: MemorySession, turn: MemoryTurn, outcome: 'completed' | 'failed' | 'cancelled'):
  void {
    if (turn.status === 'finished') return
    turn.status = 'finished'
    turn.phase = 'finished'
    if (session.activeTurn === turn) session.activeTurn = null
    this.#append(session, turn.generation, { kind: 'turn.finished', turnId: turn.turnId, outcome })
    this.#append(session, turn.generation, { kind: 'session.quiescent' })
  }

  #append(session: MemorySession, generation: number, body: Record<string, unknown>): RuntimeEvent {
    const event = parseRuntimeEvent({
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      seq: session.events.length + 1,
      sessionId: session.sessionId,
      generation,
      ...body,
    })
    session.events.push(event)
    for (const wake of [...session.waiters]) wake()
    return event
  }

  #storeReceipt(
    session: MemorySession,
    command: RuntimeCommand,
    fingerprint: string,
    value: unknown,
  ): RuntimeCommandReceipt {
    const receipt = parseRuntimeReceipt(value)
    session.commands.set(command.commandId, { fingerprint, receipt })
    return structuredClone(receipt)
  }

  #observe(binding: RuntimeBinding, afterCursor: number): AsyncIterable<RuntimeEvent> {
    if (!Number.isInteger(afterCursor) || afterCursor < 0 || afterCursor > Number.MAX_SAFE_INTEGER) {
      throw new RuntimeRequestError('invalid-message', 'observe 需要非负整数游标')
    }
    if (afterCursor < binding.minCursor) {
      throw new RuntimeRequestError('cursor-too-old', '请求的游标早于本绑定保留的历史')
    }
    const session = this.#requireSession(binding.sessionId)
    // This is a synchronous boundary check at observe() call time. A cursor
    // ahead of current head would otherwise wait forever or skip future events
    // numbered up to that invalid starting point.
    if (afterCursor > session.events.length) {
      throw new RuntimeRequestError('cursor-after-head', 'observe 的游标超过了调用时的会话头游标')
    }
    let cursor = afterCursor
    let closed = false
    const wakeAll = () => {
      for (const wake of [...session.waiters]) wake()
    }
    const iterator: AsyncIterableIterator<RuntimeEvent> = {
      [Symbol.asyncIterator]() { return this },
      async next() {
        while (!closed) {
          const nextEvent = session.events.find(event => event.seq > cursor)
          if (nextEvent) {
            cursor = nextEvent.seq
            return { done: false, value: structuredClone(nextEvent) }
          }
          await new Promise<void>(resolve => {
            const wake = () => {
              session.waiters.delete(wake)
              resolve()
            }
            session.waiters.add(wake)
          })
        }
        return { done: true, value: undefined }
      },
      async return() {
        closed = true
        wakeAll()
        return { done: true, value: undefined }
      },
    }
    return iterator
  }
}
