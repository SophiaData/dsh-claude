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
  ClaudeWriteAuthority,
} from './port.ts'

export type ClaudeAdapterErrorCode =
  | 'launch-failed'
  | 'resume-mismatch'
  | 'init-mismatch'
  | 'stale-generation'
  | 'quiescence-unknown'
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
  /** Must be supplied explicitly; there is no implicit generation 1. */
  readonly generation: number
  /** Host-injected single-writer fence consulted before conversational effects. */
  readonly writeAuthority: ClaudeWriteAuthority
  /** Present only when restoring this exact external session, directory and policy. */
  readonly resume?: ClaudeSessionRef
  /** Optional explicitly supplied values to scrub from mapped output; never persisted. */
  readonly redactSecrets?: readonly string[]
  readonly idFactory?: (prefix: string) => string
  /** Grace after an interrupt request before escalating to terminate. Default 5000 ms. */
  readonly cancelGraceMs?: number
  /** Injectable bounded timer used only for cancel escalation tests/embedding. */
  readonly timers?: ClaudeCancelTimers
}

export interface ClaudeCancelTimers {
  schedule(delayMs: number, callback: () => void): () => void
}

/** Cleanup result. It never clears an unresolved business outcome or grants write authority. */
export interface ClaudeCleanupResult {
  readonly status: 'quiescent' | 'cleanup-unknown'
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

interface CancelEscalation {
  readonly turnId: string
  readonly cancelCommandId: string
  graceCancel: (() => void) | null
  interrupted: boolean
  escalated: boolean
}

const defaultTimers: ClaudeCancelTimers = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, delayMs)
    ;(handle as { unref?: () => void }).unref?.()
    return () => clearTimeout(handle)
  },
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
  readonly #writeAuthority: ClaudeWriteAuthority
  readonly #cancelGraceMs: number
  readonly #timers: ClaudeCancelTimers
  readonly #requestedResume: ClaudeSessionRef | null
  readonly #redactor: ClaudeRedactor
  readonly #newId: (prefix: string) => string
  readonly #events: ClaudeEvent[] = []
  readonly #tools = new Map<string, ToolRecord>()
  readonly #approvals = new Map<string, ToolRecord>()
  readonly #commands = new Map<string, StoredCommand>()
  readonly #inFlight = new Map<string, InFlightCommand>()
  readonly #quiescentWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = []
  readonly #readyPromise: Promise<void>
  readonly #finalizedPromise: Promise<void>
  readonly #terminalSignal: Promise<void>
  #resolveReady!: () => void
  #rejectReady!: (error: Error) => void
  #resolveFinalized!: () => void
  #signalTerminal!: () => void
  #readySettled = false
  #emittedReady = false
  #session: ClaudeTransportSession | null = null
  #ref: ClaudeSessionRef | null = null
  #reportedCwd: string | null = null
  #phase: Phase = 'starting'
  #turn: ActiveTurn | null = null
  #exitInfo: ClaudeTransportExit | null = null
  #readerEnded = false
  #finalized = false
  #quiescent = false
  #submitting = false
  #releasing = false
  #terminating = false
  #forcedTerminationRequested = false
  #terminatePromise: Promise<ClaudeCleanupResult> | null = null
  #buffered: SDKMessage[] = []
  #unresolvedCommandId: string | null = null
  #closePromise: Promise<void> | null = null
  #cancelEscalation: CancelEscalation | null = null

  private constructor(options: ClaudeAdapterOptions) {
    if (options.workingDirectory.length === 0) throw new ClaudeAdapterError('launch-failed', 'workingDirectory 不能为空')
    const generation = options.generation
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new ClaudeAdapterError('launch-failed', 'generation 必须显式提供且为正整数')
    }
    if (typeof options.writeAuthority?.isCurrent !== 'function') {
      throw new ClaudeAdapterError('launch-failed', '必须注入宿主提供的 writeAuthority，generation 不是本地默认标签')
    }
    const cancelGraceMs = options.cancelGraceMs ?? 5000
    if (!Number.isFinite(cancelGraceMs) || cancelGraceMs < 0) {
      throw new ClaudeAdapterError('launch-failed', 'cancelGraceMs 必须为非负有限数')
    }
    this.generation = generation
    this.#transport = options.transport
    this.#workingDirectory = options.workingDirectory
    this.#policy = clonePolicy(options.permissionPolicy)
    this.#writeAuthority = options.writeAuthority
    this.#cancelGraceMs = cancelGraceMs
    this.#timers = options.timers ?? defaultTimers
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
    this.#terminalSignal = new Promise<void>(resolve => { this.#signalTerminal = resolve })
  }

  static async start(options: ClaudeAdapterOptions): Promise<ClaudeSessionAdapter> {
    const adapter = new ClaudeSessionAdapter(options)
    await adapter.#startTransport()
    return adapter
  }

  get phase(): string { return this.#phase }
  get events(): readonly ClaudeEvent[] { return structuredClone(this.#events) }
  get sessionRef(): ClaudeSessionRef | null { return this.#ref ? cloneRef(this.#ref) : null }
  /** Last CLI-reported cwd (per-turn metadata). Never replaces the launch cwd or policy root. */
  get reportedWorkingDirectory(): string | null { return this.#reportedCwd }

  async waitForQuiescence(): Promise<void> {
    if (this.#quiescent) return
    if (this.#finalized) throw this.#quiescenceUnknownError()
    await new Promise<void>((resolve, reject) => {
      this.#quiescentWaiters.push({ resolve, reject })
    })
  }

  /**
   * Terminal-cleanup observation that, once `exit` is observed, always settles
   * to 'quiescent' (confirmed exit with no pending work) or 'cleanup-unknown'
   * (including unknown exit). Unlike waitForQuiescence it never rejects on
   * unknown exit evidence. Without any exit observation it may stay pending.
   */
  async waitForSettled(): Promise<'quiescent' | 'cleanup-unknown'> {
    if (this.#quiescent) return 'quiescent'
    if (this.#finalized) return 'cleanup-unknown'
    await this.#finalizedPromise
    return this.#quiescent ? 'quiescent' : 'cleanup-unknown'
  }

  #quiescenceUnknownError(): ClaudeAdapterError {
    return new ClaudeAdapterError('quiescence-unknown',
      'Claude transport reached a terminal state without confirmed process exit; quiescence is unknown')
  }

  /**
   * Independent resource cleanup for the current owner. It is intentionally
   * not a ClaudeCommand/release receipt: it still runs when a prior outcome is
   * unresolved or the write authority was revoked, and it never clears that
   * unresolved outcome. It force-terminates and closes the transport, then
   * reports quiescence only from the exit observation. Idempotent.
   */
  async terminate(): Promise<ClaudeCleanupResult> {
    if (this.#terminatePromise !== null) return this.#terminatePromise
    this.#terminatePromise = this.#terminateNow()
    return this.#terminatePromise
  }

  async #terminateNow(): Promise<ClaudeCleanupResult> {
    if (this.#finalized) {
      return { status: this.#quiescent ? 'quiescent' : 'cleanup-unknown' }
    }
    this.#terminating = true
    const state = this.#cancelEscalation
    if (state) {
      state.graceCancel?.()
      state.graceCancel = null
      state.escalated = true
    }
    if (this.#session) this.#beginForcedCleanup()
    await this.#finalizedPromise
    return { status: this.#quiescent ? 'quiescent' : 'cleanup-unknown' }
  }

  /**
   * Single-flight best-effort teardown shared by cancel escalation and the
   * public terminate(). terminate() and close() are requests, not proof of
   * exit; neither promise may block lifecycle settlement or be issued twice.
   */
  #beginForcedCleanup(): void {
    if (this.#finalized) return
    this.#requestTerminateOnce()
    this.#requestCloseOnce()
  }

  #requestTerminateOnce(): void {
    if (this.#forcedTerminationRequested) return
    this.#forcedTerminationRequested = true
    const session = this.#session
    if (!session) return
    void Promise.resolve().then(() => session.terminate()).then(() => undefined, () => undefined)
  }

  #requestCloseOnce(): void {
    void this.#closeSession().catch(() => undefined)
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
    if (!this.#hasAuthority()) {
      this.#phase = 'failed'
      this.#readySettled = true
      throw new ClaudeAdapterError('stale-generation', '该 generation 不持有当前写入授权，未启动 transport')
    }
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
      // An invalid init or early exit rejects the ready promise. The caller
      // never receives an adapter, so stop the owned process here through the
      // same single-flight forced cleanup; never emit session-ready.
      // A hanging/rejecting teardown promise cannot block exit settlement.
      this.#beginForcedCleanup()
      this.#phase = 'failed'
      if (error instanceof ClaudeAdapterError) throw error
      throw new ClaudeAdapterError('launch-failed', `Claude transport did not become ready: ${this.#errorText(error)}`)
    }
  }

  #errorText(error: unknown): string {
    return this.#redactor.redact(error instanceof Error ? error.message : String(error))
  }

  #hasAuthority(): boolean {
    try {
      return this.#writeAuthority.isCurrent(this.generation) === true
    } catch {
      return false
    }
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
        // Exit observation is a terminal fence; frames arriving afterwards
        // are never processed, even if the iterator remains open.
        if (this.#exitInfo !== null || this.#finalized) return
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
      // A pre-ready reader failure leaves the caller no adapter to clean up;
      // force-stop the owned process here rather than only requesting close.
      if (!this.#emittedReady) this.#beginForcedCleanup()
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
    // Unknown exit means the process may still be alive. Request the shared
    // single-flight forced teardown before finalization, while #finalized is
    // still false, so a pre-ready failure or later public terminate() cannot
    // silently skip termination. Cleanup promises remain best-effort.
    if (exit.kind === 'unknown') this.#beginForcedCleanup()
    // Wake an in-flight submit immediately so it can settle unknown and clear
    // pending work before finalization is allowed to emit quiescent.
    this.#signalTerminal()
    this.#maybeFinalize()
  }

  #rejectReadyOnce(error: Error): void {
    if (this.#readySettled) return
    this.#readySettled = true
    this.#rejectReady(error)
  }

  #maybeFinalize(): void {
    // The exit observation is authoritative and terminal. Do not wait for a
    // reader that may stay open forever after an unknown/confirmed exit.
    if (this.#finalized || this.#exitInfo === null) return
    // An in-flight submit must first settle its own receipt and clear
    // #submitting. The exit signal races that submit; finalizing before it
    // settles would emit quiescent while pending work and a public caller
    // remain outstanding.
    if (this.#submitting) return
    this.#finalized = true
    this.#stopCancelEscalation()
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
      for (const waiter of this.#quiescentWaiters.splice(0)) waiter.resolve()
    } else if (!this.#quiescent) {
      // Exit is already terminal but unconfirmed: no future evidence can turn
      // it into quiescence. Wake every waiter with a typed error.
      const error = this.#quiescenceUnknownError()
      for (const waiter of this.#quiescentWaiters.splice(0)) waiter.reject(error)
    }
    this.#resolveFinalized()
  }

  #stopCancelEscalation(): void {
    const state = this.#cancelEscalation
    if (state === null) return
    state.graceCancel?.()
    state.graceCancel = null
    state.escalated = true
    this.#cancelEscalation = null
  }

  #handleSdkMessage(message: SDKMessage): void {
    if (this.#finalized || this.#exitInfo !== null) return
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
      if (!this.#hasAuthority()) {
        this.#phase = 'failed'
        this.#rejectReadyOnce(new ClaudeAdapterError('stale-generation', '初始化期间写入授权已失效'))
        this.#beginForcedCleanup()
        return
      }
      const resume = this.#requestedResume
      // system/init is per-turn metadata. A fresh launch checks its initial
      // cwd against the immutable launch root; a resume checks the persisted
      // Claude session id, because a foreground `cd` can change reported cwd.
      const mismatch = init === null
        || (resume !== null ? init.sessionId !== resume.sessionId : init.cwd !== this.#workingDirectory)
      if (mismatch) {
        this.#phase = 'failed'
        this.#rejectReadyOnce(new ClaudeAdapterError(resume !== null ? 'resume-mismatch' : 'init-mismatch',
          resume !== null
            ? 'SDK 初始化未返回原恢复会话 ID，拒绝继续该所有权'
            : '首次 SDK 初始化目录与请求的启动工作目录不一致'))
        this.#beginForcedCleanup()
        return
      }
      this.#reportedCwd = init.cwd
      const ref: ClaudeSessionRef = {
        sessionId: init.sessionId,
        // The launch root stays immutable even if a resumed CLI reports a
        // different per-turn cwd after `cd`.
        workingDirectory: this.#workingDirectory,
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
    if (this.#ref === null) return
    // Every later init must keep the accepted session id. Its reported cwd is
    // only display/binding metadata and may legitimately change after `cd`.
    if (init !== null && init.sessionId === this.#ref.sessionId) {
      this.#reportedCwd = init.cwd
      return
    }
    if (this.#phase === 'ready' || this.#phase === 'starting') {
      this.#phase = 'disconnected'
      this.#beginForcedCleanup()
    }
  }

  readonly #onPermissionRequest: ClaudePermissionHandler = async (toolName, _input, options) => {
    const turn = this.#turn
    // Fail closed once cancellation was accepted, cleanup/release began, or
    // this generation lost write authority. This check precedes duplicate
    // lookup so a callback arriving after cancellation cannot reuse or create
    // a pending approval that could later be approved.
    if (!turn || this.#phase !== 'ready' || turn.cancelCommandId !== null
      || this.#releasing || this.#terminating || !this.#hasAuthority()) {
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
    if (decision === 'approved') {
      const canAllow = turn.cancelCommandId === null && this.#phase === 'ready'
        && !this.#releasing && !this.#terminating && this.#hasAuthority()
      if (!canAllow) decision = 'cancelled'
    }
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
    // An in-flight session.submit() is not yet a turn, but it may still create
    // one. Release must neither race it nor let it publish a late accepted turn.
    if (this.#submitting) return true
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
    // Store the actual work promise so concurrent same-ID callers observe the
    // same receipt or the same unexpected failure (never a dangling waiter).
    const promise = (async () => await work(fingerprint))()
    this.#inFlight.set(command.commandId, { fingerprint, promise })
    try {
      const receipt = await promise
      return structuredClone(receipt)
    } finally {
      this.#inFlight.delete(command.commandId)
    }
  }

  #validateCommon(command: ClaudeCommand, fingerprint: string): ClaudeCommandReceipt | null {
    if (command.generation !== this.generation) return this.#storeReceipt(command, fingerprint,
      this.#rejected(command, 'stale-generation'))
    // The injected Host authority can revoke this adapter even though its own
    // immutable label still matches command.generation.
    if (!this.#hasAuthority()) return this.#storeReceipt(command, fingerprint,
      this.#rejected(command, 'stale-generation'))
    if (this.#phase === 'released') {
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
    if (this.#terminating) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cleanup-pending'))
    if (this.#cancelEscalation !== null) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cancellation-pending'))
    }
    if (this.#turn || this.#submitting) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'turn-active'))
    }
    const session = this.#session
    // Allocate the turn id before any transport side effect: if an injected
    // factory throws, no prompt was delivered and concurrent same-ID callers
    // can reject together without leaving an unrecorded send behind.
    const turnId = this.#newId('turn')
    this.#submitting = true
    let sendSettled: Promise<'delivered' | 'rejected'>
    try {
      // Always attach handlers to the send promise, even if an exit signal
      // wins the race, so a late rejection can never be unhandled.
      sendSettled = Promise.resolve(session.submit(command.prompt)).then(
        () => 'delivered' as const, () => 'rejected' as const)
    } catch {
      sendSettled = Promise.resolve('rejected' as const)
    }
    const first = await Promise.race([sendSettled, this.#terminalSignal.then(() => 'terminal' as const)])
    if (first === 'terminal' || first === 'rejected') {
      this.#submitting = false
      this.#buffered = []
      this.#unresolvedCommandId = command.commandId
      const receipt = this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation,
        status: 'outcome-unknown',
        reason: first === 'terminal' ? 'completion-unknown' : 'acceptance-unknown',
      })
      // Exit may already be observed while submit was pending. Now that the
      // pending work is cleared, finalization may emit quiescent.
      this.#maybeFinalize()
      return receipt
    }
    this.#submitting = false
    const buffered = this.#buffered.splice(0)
    // Re-check every ownership/cleanup condition after the await. A transport
    // delivery that completes only after release/terminate/revocation began
    // must never publish a new turn or an accepted receipt.
    if (this.#phase !== 'ready' || this.#session !== session || this.#releasing
      || this.#terminating || this.#exitInfo !== null || this.#finalized || !this.#hasAuthority()) {
      this.#unresolvedCommandId = command.commandId
      const receipt = this.#storeReceipt(command, fingerprint, {
        commandId: command.commandId, generation: command.generation,
        status: 'outcome-unknown', reason: 'completion-unknown',
      })
      this.#maybeFinalize()
      return receipt
    }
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
    if (this.#terminating) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cleanup-pending'))
    const turn = this.#turn
    // Access to a stale approval ID must never revive or approve it after the
    // accepted cancel, even before the SDK confirms interruption.
    if (turn && turn.cancelCommandId !== null) {
      return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'approval-already-resolved'))
    }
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
    if (this.#terminating) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cleanup-pending'))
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
    // Cancellation receipt/observation is not quiescence. Interrupt the SDK
    // once, then escalate to forced termination if it fails or the bounded
    // grace expires without confirmed exit. Only exit observation plus no
    // pending work can ever emit quiescent.
    const state: CancelEscalation = {
      turnId: turn.turnId, cancelCommandId: command.commandId, graceCancel: null,
      interrupted: false, escalated: false,
    }
    this.#cancelEscalation = state
    const session = this.#session
    void this.#interruptForCancel(state, session).catch(() => undefined)
    return receipt
  }

  async #interruptForCancel(state: CancelEscalation, session: ClaudeTransportSession): Promise<void> {
    if (!this.#cancelStateActive(state) || state.interrupted) return
    state.interrupted = true
    // Install the bounded grace before awaiting interrupt: a promise that
    // never resolves must still escalate to forced termination.
    state.graceCancel = this.#timers.schedule(this.#cancelGraceMs, () => {
      if (this.#cancelStateActive(state)) this.#escalateCancel(state)
    })
    if (!this.#hasAuthority()) {
      // Revoked mid-cancel: do not issue further control writes to the old
      // conversation, but still terminate this adapter's owned process.
      this.#escalateCancel(state)
      return
    }
    try {
      await session.interrupt()
    } catch {
      if (this.#cancelStateActive(state)) this.#escalateCancel(state)
    }
  }

  #cancelStateActive(state: CancelEscalation): boolean {
    return !this.#finalized && !state.escalated && this.#cancelEscalation === state
  }

  #escalateCancel(state: CancelEscalation): void {
    if (!this.#cancelStateActive(state)) return
    state.escalated = true
    state.graceCancel?.()
    state.graceCancel = null
    const session = this.#session
    if (!session) return
    // Force termination is resource cleanup of our own transport. It is valid
    // even if authority was revoked after cancellation; it grants no write
    // authority. It shares one single-flight teardown with public terminate().
    this.#beginForcedCleanup()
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
    if (this.#terminating) return this.#storeReceipt(command, fingerprint, this.#rejected(command, 'cleanup-pending'))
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
    // Closing is a best-effort request. A hanging/rejecting close promise must
    // not block settlement of the authoritative exit observation.
    this.#requestCloseOnce()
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
