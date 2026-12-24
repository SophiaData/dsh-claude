/**
 * Internal M2 Claude adapter slice. This is not a RuntimeProvider, is not
 * exported from the package and does not launch Claude. It drives an injected
 * ClaudeTransport and records structured events for tests/prototyping.
 *
 * Actual CLI text, permission callback delivery, interrupt timing, process
 * cleanup and resume remain unverified until authorized live evidence exists.
 */
import { randomUUID } from 'node:crypto'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { samePermissionPolicy, type RuntimePermissionPolicy } from '../contract.ts'
import {
  ClaudeMessageMapper,
  ClaudeRedactor,
  evaluateClaudeToolRequest,
  readClaudeSessionInit,
  readClaudeToolResults,
} from './mapper.ts'
import type {
  ClaudeCommand,
  ClaudeCommandReceipt,
  ClaudeEvent,
  ClaudePermissionHandler,
  ClaudePermissionResult,
  ClaudeSessionRef,
  ClaudeTransport,
  ClaudeTransportExit,
  ClaudeTransportSession,
} from './port.ts'

export type ClaudeAdapterErrorCode =
  | 'launch-failed'
  | 'resume-mismatch'
  | 'init-mismatch'
  | 'approval-not-found'
  | 'approval-already-resolved'

export class ClaudeAdapterError extends Error {
  readonly code: ClaudeAdapterErrorCode

  constructor(code: ClaudeAdapterErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ClaudeAdapterError'
    this.code = code
  }
}

export interface ClaudeAdapterOptions {
  readonly transport: ClaudeTransport
  readonly workingDirectory: string
  readonly permissionPolicy: RuntimePermissionPolicy
  readonly generation?: number
  /** Present only when restoring this exact external session, directory and policy. */
  readonly resume?: ClaudeSessionRef
  /** Optional explicitly supplied values to scrub from mapped output; never persisted. */
  readonly redactSecrets?: readonly string[]
  readonly idFactory?: (prefix: string) => string
}

type Phase = 'starting' | 'ready' | 'disconnected' | 'exited' | 'released' | 'failed'
type ToolOutcome = 'completed' | 'failed' | 'denied' | 'cancelled' | 'outcome-unknown'
type ToolStatus = 'awaiting-approval' | 'running' | 'terminal'
type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'outcome-unknown'

interface ToolRecord {
  readonly turnId: string
  readonly toolUseId: string
  readonly toolName: string
  readonly approvalId: string | null
  status: ToolStatus
  outcome?: ToolOutcome
  resolvePermission: ((result: ClaudePermissionResult) => void) | null
  decisionPromise: Promise<ClaudePermissionResult> | null
  cleanupAbort: (() => void) | null
}

interface ActiveTurn {
  readonly turnId: string
  readonly submitCommandId: string
  readonly mapper: ClaudeMessageMapper
  cancelCommandId: string | null
}

interface StoredCommand {
  readonly fingerprint: string
  readonly receipt: ClaudeCommandReceipt
}

interface InFlightCommand {
  readonly fingerprint: string
  readonly promise: Promise<ClaudeCommandReceipt>
}

export function claudeCommandFingerprint(command: ClaudeCommand): string {
  switch (command.kind) {
    case 'command.submit':
      return JSON.stringify([command.kind, command.commandId, command.generation, command.prompt])
    case 'command.approval-decide':
      return JSON.stringify([command.kind, command.commandId, command.generation, command.turnId,
        command.approvalId, command.decision])
    case 'command.cancel':
    case 'command.release':
      return JSON.stringify([command.kind, command.commandId, command.generation])
  }
}

function clonePolicy(policy: RuntimePermissionPolicy): RuntimePermissionPolicy {
  return policy.toolPolicy === 'disabled'
    ? { toolPolicy: 'disabled' }
    : { toolPolicy: 'approval-required', allowedTools: [...policy.allowedTools] }
}

function cloneRef(ref: ClaudeSessionRef): ClaudeSessionRef {
  return {
    sessionId: ref.sessionId,
    workingDirectory: ref.workingDirectory,
    permissionPolicy: clonePolicy(ref.permissionPolicy),
  }
}

/**
 * Stateful coordinator around the pure mapper. All effects go through the
 * injected transport; the class itself imports no SDK runtime or process API.
 */
export class ClaudeSessionAdapter {
  readonly generation: number
  readonly #transport: ClaudeTransport
  readonly #workingDirectory: string
  readonly #policy: RuntimePermissionPolicy
  readonly #requestedResume: ClaudeSessionRef | null
  readonly #redactor: ClaudeRedactor
  readonly #newId: (prefix: string) => string
  readonly #events: ClaudeEvent[] = []
  readonly #tools = new Map<string, ToolRecord>()
  readonly #approvals = new Map<string, ToolRecord>()
  readonly #commands = new Map<string, StoredCommand>()
  readonly #inFlight = new Map<string, InFlightCommand>()
  readonly #quiescentWaiters: Array<() => void> = []
  readonly #readyPromise: Promise<void>
  readonly #finalizedPromise: Promise<void>
  #resolveReady!: () => void
  #rejectReady!: (error: Error) => void
  #resolveFinalized!: () => void
  #readySettled = false
  #emittedReady = false
  #session: ClaudeTransportSession | null = null
  #ref: ClaudeSessionRef | null = null
  #phase: Phase = 'starting'
  #turn: ActiveTurn | null = null
  #exitInfo: ClaudeTransportExit | null = null
  #readerEnded = false
  #finalized = false
  #quiescent = false
  #submitting = false
  #releasing = false
  #buffered: SDKMessage[] = []
  #unresolvedCommandId: string | null = null
  #closePromise: Promise<void> | null = null

  private constructor(options: ClaudeAdapterOptions) {
    if (options.workingDirectory.length === 0) throw new ClaudeAdapterError('launch-failed', 'workingDirectory 不能为空')
    const generation = options.generation ?? 1
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new ClaudeAdapterError('launch-failed', 'generation 必须为正整数')
    }
    this.generation = generation
    this.#transport = options.transport
    this.#workingDirectory = options.workingDirectory
    this.#policy = clonePolicy(options.permissionPolicy)
    this.#redactor = new ClaudeRedactor(options.redactSecrets ?? [])
    this.#newId = options.idFactory ?? (prefix => `${prefix}-${randomUUID()}`)
    this.#requestedResume = options.resume ? cloneRef(options.resume) : null
    if (this.#requestedResume) {
      const ref = this.#requestedResume
      if (ref.sessionId.length === 0 || ref.workingDirectory !== this.#workingDirectory
        || !samePermissionPolicy(ref.permissionPolicy, this.#policy)) {
        throw new ClaudeAdapterError('resume-mismatch', '恢复要求原会话、工作目录和权限策略完全一致')
      }
    }
    this.#readyPromise = new Promise<void>((resolve, reject) => {
      this.#resolveReady = resolve
      this.#rejectReady = reject
    })
    this.#finalizedPromise = new Promise<void>(resolve => { this.#resolveFinalized = resolve })
  }

  static async start(options: ClaudeAdapterOptions): Promise<ClaudeSessionAdapter> {
    const adapter = new ClaudeSessionAdapter(options)
    await adapter.#startTransport()
    return adapter
  }

  get phase(): string { return this.#phase }
  get events(): readonly ClaudeEvent[] { return structuredClone(this.#events) }
  get sessionRef(): ClaudeSessionRef | null { return this.#ref ? cloneRef(this.#ref) : null }

  async waitForQuiescence(): Promise<void> {
    if (this.#quiescent) return
    await new Promise<void>(resolve => { this.#quiescentWaiters.push(resolve) })
  }

  async submit(command: Extract<ClaudeCommand, { kind: 'command.submit' }>): Promise<ClaudeCommandReceipt> {
    return this.#withCommand(command, fingerprint => this.#submitNew(command, fingerprint))
  }

  async decideApproval(
    command: Extract<ClaudeCommand, { kind: 'command.approval-decide' }>,
  ): Promise<ClaudeCommandReceipt> {
    return this.#withCommand(command, fingerprint => this.#decideApprovalNew(command, fingerprint))
  }

  async cancel(command: Extract<ClaudeCommand, { kind: 'command.cancel' }>): Promise<ClaudeCommandReceipt> {
    return this.#withCommand(command, fingerprint => this.#cancelNew(command, fingerprint))
  }

  async release(command: Extract<ClaudeCommand, { kind: 'command.release' }>): Promise<ClaudeCommandReceipt> {
    return this.#withCommand(command, fingerprint => this.#releaseNew(command, fingerprint))
  }

  /** Test control representing the Host's approval timer; not a wire command. */
  expireApproval(approvalId: string): void {
    const record = this.#approvals.get(approvalId)
    if (!record || !this.#turn || record.turnId !== this.#turn.turnId) {
      throw new ClaudeAdapterError('approval-not-found', '该审批不存在或不属于当前 turn')
    }
    if (record.status !== 'awaiting-approval') {
      throw new ClaudeAdapterError('approval-already-resolved', '该审批已决定')
    }
    this.#settleApproval(record, 'expired', undefined)
  }

  async #startTransport(): Promise<void> {
    let session: ClaudeTransportSession
    try {
      session = await this.#transport.launch({
        mode: this.#requestedResume
          ? { kind: 'resume', ref: cloneRef(this.#requestedResume) }
          : { kind: 'fresh' },
        workingDirectory: this.#workingDirectory,
        permissionPolicy: clonePolicy(this.#policy),
        onPermissionRequest: this.#onPermissionRequest,
      })
    } catch (error) {
      this.#phase = 'failed'
      this.#readySettled = true
      throw new ClaudeAdapterError('launch-failed', `Claude transport launch failed: ${this.#errorText(error)}`)
    }
    this.#session = session
    void this.#runReader(session)
    void this.#watchExit(session)
    try {
      await this.#readyPromise
    } catch (error) {
      // An invalid init or early exit rejects the ready promise. Stop the
      // provider before returning the error; never emit session-ready.
      try { await this.#closeSession() } catch { /* cleanup error cannot revoke the rejection */ }
      await this.#finalizedPromise
      this.#phase = 'failed'
      if (error instanceof ClaudeAdapterError) throw error
      throw new ClaudeAdapterError('launch-failed', `Claude transport did not become ready: ${this.#errorText(error)}`)
    }
  }

  #errorText(error: unknown): string {
    return this.#redactor.redact(error instanceof Error ? error.message : String(error))
  }

  #closeSession(): Promise<void> {
    if (this.#closePromise === null) {
      const session = this.#session
      this.#closePromise = session
        ? Promise.resolve().then(() => session.close())
        : Promise.resolve()
    }
    return this.#closePromise
  }

  async #runReader(session: ClaudeTransportSession): Promise<void> {
    try {
      for await (const message of session) {
        if (this.#submitting) {
          // Do not publish a turn/event until delivery of its submit is known.
          // If send rejects, these buffered SDK frames are discarded.
          this.#buffered.push(message)
          continue
        }
        this.#handleSdkMessage(message)
      }
    } catch {
      // The exit observation, not a transport exception's text, decides
      // quiescence. A lost stream can never prove the process is gone.
    } finally {
      this.#readerEnded = true
      if (this.#phase === 'ready') this.#phase = 'disconnected'
      if (!this.#readySettled) {
        this.#rejectReadyOnce(new ClaudeAdapterError('launch-failed', 'Claude transport ended before session-ready'))
      }
      this.#maybeFinalize()
    }
  }

  async #watchExit(session: ClaudeTransportSession): Promise<void> {
    let exit: ClaudeTransportExit
    try {
      exit = await session.exit
    } catch {
      exit = { kind: 'unknown', reason: 'exit-observation-failed' }
    }
    this.#exitInfo = exit
    this.#maybeFinalize()
  }

  #rejectReadyOnce(error: Error): void {
    if (this.#readySettled) return
    this.#readySettled = true
    this.#rejectReady(error)
  }

  #maybeFinalize(): void {
    if (this.#finalized || !this.#readerEnded || this.#exitInfo === null) return
    this.#finalized = true
    const confirmedExit = this.#exitInfo.kind === 'exited'
    if (!this.#readySettled) {
      this.#rejectReadyOnce(new ClaudeAdapterError('launch-failed',
        confirmedExit ? 'Claude transport exited before session-ready' : 'Claude transport exit could not be confirmed before session-ready'))
    }
    const turn = this.#turn
    if (turn) {
      for (const record of this.#tools.values()) {
        if (record.turnId !== turn.turnId) continue
        if (record.status === 'awaiting-approval') this.#settleApproval(record, 'cancelled', undefined)
        else if (record.status === 'running') this.#terminalTool(record, 'outcome-unknown')
      }
      const outcome: TurnOutcome = turn.cancelCommandId !== null && confirmedExit ? 'cancelled' : 'outcome-unknown'
      this.#emit({ kind: 'turn-finished', generation: this.generation, turnId: turn.turnId, outcome })
      this.#turn = null
    }
    if (this.#phase !== 'failed' && this.#phase !== 'released') {
      this.#phase = confirmedExit ? 'exited' : 'disconnected'
    }
    if (confirmedExit && this.#emittedReady && !this.#quiescent) {
      this.#quiescent = true
      this.#emit({ kind: 'quiescent', generation: this.generation })
      for (const resolve of this.#quiescentWaiters.splice(0)) resolve()
    }
    this.#resolveFinalized()
  }

  #handleSdkMessage(message: SDKMessage): void {
    if (message.type === 'system' && message.subtype === 'init') {
      this.#handleInit(message)
      return
    }
    if (this.#phase !== 'ready' || !this.#turn) return
    const turn = this.#turn
    if (message.type === 'user') {
      for (const result of readClaudeToolResults(message)) {
        const record = this.#tools.get(result.toolUseId)
        if (!record || record.turnId !== turn.turnId || record.status !== 'running') continue
        this.#terminalTool(record, result.isError ? 'failed' : 'completed')
      }
      return
    }
    for (const event of turn.mapper.map(message)) {
      if (event.kind === 'turn-finished') {
        this.#completeTurn(turn, event.outcome)
      } else {
        this.#emit(event)
      }
    }
  }

  #handleInit(message: Extract<SDKMessage, { type: 'system'; subtype: 'init' }>): void {
    const init = readClaudeSessionInit(message)
    if (!this.#emittedReady) {
      if (this.#phase !== 'starting') return
      const resume = this.#requestedResume
      const mismatch = init === null || init.cwd !== this.#workingDirectory
        || (resume !== null && (init.sessionId !== resume.sessionId || init.cwd !== resume.workingDirectory))
      if (mismatch) {
        this.#phase = 'failed'
        this.#rejectReadyOnce(new ClaudeAdapterError(resume !== null ? 'resume-mismatch' : 'init-mismatch',
          resume !== null
            ? 'SDK 初始化未返回原恢复会话与目录，拒绝继续该所有权'
            : 'SDK 初始化目录与请求的工作目录不一致'))
        void this.#closeSession().catch(() => undefined)
        return
      }
      const ref: ClaudeSessionRef = {
        sessionId: init.sessionId,
        workingDirectory: init.cwd,
        permissionPolicy: clonePolicy(this.#policy),
      }
      this.#ref = ref
      this.#phase = 'ready'
      this.#emittedReady = true
      this.#emit({ kind: 'session-ready', generation: this.generation, session: cloneRef(ref), resumed: resume !== null })
      this.#readySettled = true
      this.#resolveReady()
      return
    }
    // The SDK may repeat init on reconnect; only an identical identity is benign.
    if (init !== null && this.#ref !== null && init.sessionId === this.#ref.sessionId
      && init.cwd === this.#ref.workingDirectory) return
    if (this.#phase === 'ready') {
      this.#phase = 'disconnected'
      void this.#closeSession().catch(() => undefined)
    }
  }

  readonly #onPermissionRequest: ClaudePermissionHandler = async (toolName, _input, options) => {
    const turn = this.#turn
    if (!turn || this.#phase !== 'ready') {
      return { behavior: 'deny', message: 'Runtime is not accepting tool execution for this turn.' }
    }
    const existing = this.#tools.get(options.toolUseID)
    if (existing) {
      // A duplicate callback for the same tool call reuses its one decision.
      return existing.decisionPromise ?? { behavior: 'deny', message: 'Tool call was already closed.' }
    }
    const gate = evaluateClaudeToolRequest(this.#policy, toolName)
    if (!gate.allowed) {
      const denied: ClaudePermissionResult = {
        behavior: 'deny',
        message: gate.reason === 'tools-disabled'
          ? 'Tool execution is disabled by the runtime permission policy.'
          : 'Tool is not on the runtime permission allowlist.',
      }
      const record: ToolRecord = {
        turnId: turn.turnId, toolUseId: options.toolUseID, toolName, approvalId: null,
        status: 'terminal', outcome: 'denied', resolvePermission: null,
        decisionPromise: Promise.resolve(denied), cleanupAbort: null,
      }
      this.#tools.set(record.toolUseId, record)
      this.#emit({
        kind: 'tool-completed', generation: this.generation, turnId: turn.turnId,
        toolUseId: record.toolUseId, outcome: 'denied',
      })
      return record.decisionPromise
    }
    let resolvePermission!: (result: ClaudePermissionResult) => void
    const decisionPromise = new Promise<ClaudePermissionResult>(resolve => { resolvePermission = resolve })
    const approvalId = this.#newId('approval')
    const record: ToolRecord = {
      turnId: turn.turnId, toolUseId: options.toolUseID, toolName, approvalId,
      status: 'awaiting-approval', resolvePermission, decisionPromise, cleanupAbort: null,
    }
    this.#tools.set(record.toolUseId, record)
    this.#approvals.set(approvalId, record)
    this.#emit({
      kind: 'approval-requested', generation: this.generation, turnId: turn.turnId,
      approvalId, toolUseId: record.toolUseId, toolName,
    })
    if (options.signal.aborted) {
      this.#settleApproval(record, 'cancelled', undefined)
    } else {
      const onAbort = () => {
        if (record.status === 'awaiting-approval') this.#settleApproval(record, 'cancelled', undefined)
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
      record.cleanupAbort = () => options.signal.removeEventListener('abort', onAbort)
    }
    return decisionPromise
  }

  #settleApproval(
    record: ToolRecord, decision: 'approved' | 'denied' | 'expired' | 'cancelled', decisionCommandId: string | undefined,
  ): void {
    if (record.status !== 'awaiting-approval' || record.approvalId === null) return
    const turn = this.#turn
    if (!turn || turn.turnId !== record.turnId) return
    record.cleanupAbort?.()
    record.cleanupAbort = null
    const approvalId = record.approvalId
    if (decisionCommandId === undefined) {
      this.#emit({
        kind: 'approval-resolved', generation: this.generation, turnId: record.turnId,
        approvalId, decision,
      })
    } else {
      this.#emit({
        kind: 'approval-resolved', generation: this.generation, turnId: record.turnId,
        approvalId, decision, decisionCommandId,
      })
    }
    const resolvePermission = record.resolvePermission
    record.resolvePermission = null
    record.decisionPromise = null
    if (decision === 'approved') {
      record.status = 'running'
      this.#emit({
        kind: 'tool-started', generation: this.generation, turnId: record.turnId,
        toolUseId: record.toolUseId, toolName: record.toolName,
      })
      resolvePermission?.({ behavior: 'allow' })
    } else {
      record.status = 'terminal'
      record.outcome = decision === 'cancelled' ? 'cancelled' : 'denied'
      this.#emit({
        kind: 'tool-completed', generation: this.generation, turnId: record.turnId,
        toolUseId: record.toolUseId, outcome: record.outcome,
      })
      resolvePermission?.({
        behavior: 'deny',
        message: decision === 'expired'
          ? 'Tool approval expired.'
          : decision === 'cancelled'
            ? 'Tool approval was cancelled.'
            : 'The Host denied this tool request.',
      })
    }
  }

  #terminalTool(record: ToolRecord, outcome: ToolOutcome): void {
    if (record.status === 'terminal') return
    record.status = 'terminal'
    record.outcome = outcome
    record.cleanupAbort?.()
    record.cleanupAbort = null
    record.resolvePermission = null
    record.decisionPromise = null
    this.#emit({
      kind: 'tool-completed', generation: this.generation, turnId: record.turnId,
      toolUseId: record.toolUseId, outcome,
    })
  }

  #completeTurn(turn: ActiveTurn, mappedOutcome: TurnOutcome): void {
    if (this.#turn !== turn) return
    let unresolved = false
    for (const record of this.#tools.values()) {
      if (record.turnId !== turn.turnId) continue
      if (record.status === 'awaiting-approval') {
        unresolved = true
        this.#settleApproval(record, 'cancelled', undefined)
      } else if (record.status === 'running') {
        unresolved = true
        this.#terminalTool(record, 'outcome-unknown')
      }
    }
    const finalOutcome: TurnOutcome = turn.cancelCommandId !== null && mappedOutcome === 'failed'
      ? 'cancelled'
      : mappedOutcome
    this.#emit({
      kind: 'turn-finished', generation: this.generation, turnId: turn.turnId,
      outcome: unresolved && finalOutcome === 'completed' ? 'outcome-unknown' : finalOutcome,
    })
    this.#turn = null
  }

  #hasPendingWork(): boolean {
    if (this.#turn !== null) return true
    for (const record of this.#tools.values()) {
      if (record.status !== 'terminal') return true
    }
    return false
  }

  #emit(event: ClaudeEvent): void {
    this.#events.push(event)
  }

  #rejected(command: ClaudeCommand, code: Extract<ClaudeCommandReceipt, { status: 'rejected' }>['code']): ClaudeCommandReceipt {
    return { commandId: command.commandId, generation: command.generation, status: 'rejected', code }
  }

  #storeReceipt(command: ClaudeCommand, fingerprint: string, receipt: ClaudeCommandReceipt): ClaudeCommandReceipt {
    const stored = structuredClone(receipt)
    this.#commands.set(command.commandId, { fingerprint, receipt: stored })
    return structuredClone(stored)
  }

  async #withCommand(
    command: ClaudeCommand,
    work: (fingerprint: string) => ClaudeCommandReceipt | Promise<ClaudeCommandReceipt>,
  ): Promise<ClaudeCommandReceipt> {
    const fingerprint = claudeCommandFingerprint(command)
    const previous = this.#commands.get(command.commandId)
    if (previous) {
      return previous.fingerprint === fingerprint
        ? structuredClone(previous.receipt)
        : structuredClone(this.#rejected(command, 'command-id-reused'))
    }
    const inFlight = this.#inFlight.get(command.commandId)
    if (inFlight) {
      return inFlight.fingerprint === fingerprint
        ? structuredClone(await inFlight.promise)
        : structuredClone(this.#rejected(command, 'command-id-reused'))
    }
    let resolveReceipt!: (receipt: ClaudeCommandReceipt) => void
    const promise = new Promise<ClaudeCommandReceipt>(resolve => { resolveReceipt = resolve })
    this.#inFlight.set(command.commandId, { fingerprint, promise })
    try {
      const receipt = await work(fingerprint)
      resolveReceipt(structuredClone(receipt))
      return structuredClone(receipt)
    } finally {
      this.#inFlight.delete(command.commandId)
    }
  }

  #validateCommon(command: ClaudeCommand, fingerprint: string): ClaudeCommandReceipt | null {
    if (command.generation !== this.generation) return this.#storeReceipt(command, fingerprint,
      this.#rejected(command, 'stale-generation'))
    if (command.generation === this.generation && this.#phase === 'released') {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'released'))
    }
    if (this.#unresolvedCommandId !== null) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'unresolved-outcome'))
    }
    return null
  }

  async #submitNew(
    command: Extract<ClaudeCommand, { kind: 'command.submit' }>, fingerprint: string,
  ): Promise<ClaudeCommandReceipt> {
    const early = this.#validateCommon(command, fingerprint)
    if (early) return early
    if (this.#phase !== 'ready' || !this.#session) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-connected'))
    }
    if (this.#releasing) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'release-pending'))
    if (this.#turn || this.#submitting) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'turn-active'))
    }
    const session = this.#session
    this.#submitting = true
    try {
      await session.submit(command.prompt)
    } catch {
      this.#submitting = false
      this.#buffered = []
      this.#unresolvedCommandId = command.commandId
      return this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation,
        status: 'outcome-unknown', reason: 'acceptance-unknown',
      })
    }
    this.#submitting = false
    const buffered = this.#buffered.splice(0)
    if (this.#phase !== 'ready' || this.#session !== session) {
      this.#unresolvedCommandId = command.commandId
      return this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation,
        status: 'outcome-unknown', reason: 'completion-unknown',
      })
    }
    const turnId = this.#newId('turn')
    const turn: ActiveTurn = {
      turnId, submitCommandId: command.commandId,
      mapper: new ClaudeMessageMapper(this.generation, turnId, this.#redactor),
      cancelCommandId: null,
    }
    this.#turn = turn
    const receipt: ClaudeCommandReceipt = {
      commandId: command.commandId, generation: command.generation, status: 'accepted', turnId,
    }
    const stored = this.#storeReceipt(command, fingerprint, receipt)
    this.#emit({
      kind: 'turn-started', generation: this.generation, turnId, submitCommandId: command.commandId,
    })
    for (const message of buffered) this.#handleSdkMessage(message)
    return stored
  }

  #decideApprovalNew(
    command: Extract<ClaudeCommand, { kind: 'command.approval-decide' }>, fingerprint: string,
  ): ClaudeCommandReceipt {
    const early = this.#validateCommon(command, fingerprint)
    if (early) return early
    if (this.#phase !== 'ready') return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-connected'))
    if (this.#releasing) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'release-pending'))
    const turn = this.#turn
    const record = this.#approvals.get(command.approvalId)
    if (!turn || turn.turnId !== command.turnId || !record || record.turnId !== command.turnId) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'approval-not-found'))
    }
    if (record.status !== 'awaiting-approval') {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'approval-already-resolved'))
    }
    const receipt = this.#storeReceipt(command, fingerprint, {
      commandId: command.commandId, generation: command.generation, status: 'accepted', turnId: command.turnId,
    })
    this.#settleApproval(record, command.decision === 'approve' ? 'approved' : 'denied', command.commandId)
    return receipt
  }

  #cancelNew(
    command: Extract<ClaudeCommand, { kind: 'command.cancel' }>, fingerprint: string,
  ): ClaudeCommandReceipt {
    const early = this.#validateCommon(command, fingerprint)
    if (early) return early
    if (this.#phase !== 'ready' || !this.#session) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-connected'))
    }
    if (this.#releasing) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'release-pending'))
    const turn = this.#turn
    if (!turn) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'no-active-turn'))
    if (turn.cancelCommandId !== null) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cancellation-pending'))
    }
    const receipt = this.#storeReceipt(command, fingerprint, {
      commandId: command.commandId, generation: command.generation, status: 'accepted', turnId: turn.turnId,
    })
    turn.cancelCommandId = command.commandId
    this.#emit({
      kind: 'cancel-observed', generation: this.generation, turnId: turn.turnId, cancelCommandId: command.commandId,
    })
    for (const record of this.#tools.values()) {
      if (record.turnId === turn.turnId && record.status === 'awaiting-approval') {
        this.#settleApproval(record, 'cancelled', undefined)
      }
    }
    const session = this.#session
    // Cancellation receipt/observation is not quiescence. Only exit evidence
    // plus no pending tool can cause a quiescent event later.
    void Promise.resolve().then(() => session.interrupt())
      .then(() => undefined, () => undefined)
    return receipt
  }

  async #releaseNew(
    command: Extract<ClaudeCommand, { kind: 'command.release' }>, fingerprint: string,
  ): Promise<ClaudeCommandReceipt> {
    const early = this.#validateCommon(command, fingerprint)
    if (early) return early
    if (this.#phase === 'starting' || this.#phase === 'failed') {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-connected'))
    }
    if (this.#releasing) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'release-pending'))
    if (this.#hasPendingWork()) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-quiescent'))
    if (this.#quiescent) {
      this.#phase = 'released'
      return this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation, status: 'completed',
      })
    }
    const session = this.#session
    if (!session) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'not-connected'))
    this.#releasing = true
    try {
      await this.#closeSession()
    } catch {
      this.#releasing = false
      this.#unresolvedCommandId = command.commandId
      return this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation,
        status: 'outcome-unknown', reason: 'completion-unknown',
      })
    }
    await this.#finalizedPromise
    this.#releasing = false
    if (this.#quiescent) {
      this.#phase = 'released'
      return this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation, status: 'completed',
      })
    }
    this.#unresolvedCommandId = command.commandId
    return this.#storeReceipt(command, fingerprint, {
      commandId: command.commandId, generation: command.generation,
      status: 'outcome-unknown', reason: 'completion-unknown',
    })
  }
}
