/**
 * Black-box conformance suite for the proposed RuntimeProvider/RuntimeDoor
 * interface. It is reusable by a future Host integration test or adapter.
 * Passing it only shows protocol conformance for the exercised scenarios; it
 * cannot prove a real CLI executed tools, that DSH stopped its own loop, or
 * Desktop compatibility. No production code imports this runner.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  PROPOSAL_RUNTIME_PRESET_ID,
  RUNTIME_PROTOCOL_VERSION,
  parseRuntimeBinding,
  parseRuntimeCapabilities,
  parseRuntimeEvent,
  parseRuntimeReceipt,
  type RuntimeApprovalDecisionCommand,
  type RuntimeBinding,
  type RuntimeCancelCommand,
  type RuntimeCapabilities,
  type RuntimeCommandReceipt,
  type RuntimeDoor,
  type RuntimeEvent,
  type RuntimeOpenRequest,
  type RuntimePermissionPolicy,
  type RuntimeProvider,
  type RuntimeReleaseCommand,
  type RuntimeResumeRequest,
  type RuntimeSubmitCommand,
} from './contract.ts'

/**
 * Deterministic prompts an adapter or fixture may wire to the corresponding
 * scenario. They are test inputs, never part of the runtime wire protocol.
 */
export const CONFORMANCE_PROMPTS = {
  text: 'runtime-conformance:plain-text',
  cancel: 'runtime-conformance:hold-for-cancel',
  approval: 'runtime-conformance:approval-required',
} as const

export interface RuntimeConformanceOptions {
  /** Real existing directory for a real provider; the memory fixture never touches it. */
  workingDirectory: string
  /** Required for real providers to deterministically hold or request approval. */
  prompts?: {
    text?: string
    cancel?: string
    approval?: string
  }
  /** Must be the allowlisted tool which prompts.approval causes the provider to request. */
  approvalToolName?: string
  timeoutMs?: number
}

export type RuntimeConformanceCheck = {
  name: string
  status: 'passed' | 'failed' | 'skipped'
  detail?: string
}

export interface RuntimeConformanceReport {
  providerId: string | null
  passed: boolean
  checks: RuntimeConformanceCheck[]
}

type AcceptedReceipt = Extract<RuntimeCommandReceipt, { status: 'accepted' }>
type CompletedReceipt = Extract<RuntimeCommandReceipt, { status: 'completed' }>
type RejectedReceipt = Extract<RuntimeCommandReceipt, { status: 'rejected' }>

function expectAccepted(receipt: RuntimeCommandReceipt): AcceptedReceipt {
  assert.equal(receipt.status, 'accepted', `预期 accepted，得到 ${receipt.status}${receipt.status === 'rejected' ? ` (${receipt.code})` : ''}`)
  if (receipt.status !== 'accepted') throw new Error('unreachable receipt status')
  return receipt
}

function expectCompleted(receipt: RuntimeCommandReceipt): CompletedReceipt {
  assert.equal(receipt.status, 'completed', `预期 completed，得到 ${receipt.status}${receipt.status === 'rejected' ? ` (${receipt.code})` : ''}`)
  if (receipt.status !== 'completed') throw new Error('unreachable receipt status')
  return receipt
}

function expectRejected(receipt: RuntimeCommandReceipt, code?: RejectedReceipt['code']): RejectedReceipt {
  assert.equal(receipt.status, 'rejected', `预期 rejected，得到 ${receipt.status}`)
  if (receipt.status !== 'rejected') throw new Error('unreachable receipt status')
  if (code !== undefined) assert.equal(receipt.code, code, `预期拒绝码 ${code}，实际为 ${receipt.code}`)
  return receipt
}

function expectErrorCode(code: string): (error: unknown) => true {
  return (error: unknown) => {
    assert.equal((error as { code?: unknown } | null)?.code, code, `预期请求被拒绝为 ${code}`)
    return true
  }
}

function eventsOfKind<K extends RuntimeEvent['kind']>(events: readonly RuntimeEvent[], kind: K):
Extract<RuntimeEvent, { kind: K }>[] {
  return events.filter((event): event is Extract<RuntimeEvent, { kind: K }> => event.kind === kind)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时 (${timeoutMs} ms)`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Collect the ordered suffix after a receipt/binding cursor until the first
 * session.quiescent. A raw tail cursor must have contiguous sequence numbers.
 */
async function collectUntilQuiescent(
  door: RuntimeDoor, afterCursor: number, timeoutMs: number, label: string,
): Promise<RuntimeEvent[]> {
  const binding = parseRuntimeBinding(door.binding)
  const iterator = door.observe(afterCursor)[Symbol.asyncIterator]()
  const events: RuntimeEvent[] = []
  let expectedSeq = afterCursor + 1
  try {
    while (!events.some(event => event.kind === 'session.quiescent')) {
      const next = await withTimeout(iterator.next(), timeoutMs, label)
      if (next.done === true) throw new Error(`${label}: 在 session.quiescent 前事件流结束`)
      const event = parseRuntimeEvent(next.value)
      assert.equal(event.sessionId, binding.sessionId, `${label}: 事件属于其他会话`)
      assert.equal(event.seq, expectedSeq, `${label}: 会话事件游标不连续`)
      events.push(event)
      expectedSeq += 1
      assert.ok(events.length < 10_000, `${label}: 事件数量超出小规模一致性场景`)
    }
  } finally {
    await iterator.return?.()
  }
  return events
}

async function collectUntil(
  door: RuntimeDoor, afterCursor: number, predicate: (events: RuntimeEvent[]) => boolean,
  timeoutMs: number, label: string,
): Promise<RuntimeEvent[]> {
  const binding = parseRuntimeBinding(door.binding)
  const iterator = door.observe(afterCursor)[Symbol.asyncIterator]()
  const events: RuntimeEvent[] = []
  let expectedSeq = afterCursor + 1
  try {
    while (!predicate(events)) {
      const next = await withTimeout(iterator.next(), timeoutMs, label)
      if (next.done === true) throw new Error(`${label}: 等待的事件尚未出现，事件流已结束`)
      const event = parseRuntimeEvent(next.value)
      assert.equal(event.sessionId, binding.sessionId, `${label}: 事件属于其他会话`)
      assert.equal(event.seq, expectedSeq, `${label}: 会话事件游标不连续`)
      events.push(event)
      expectedSeq += 1
      assert.ok(events.length < 10_000, `${label}: 事件数量超出小规模一致性场景`)
    }
  } finally {
    await iterator.return?.()
  }
  return events
}

/**
 * Run the v1 baseline checks. Cancellation and approval checks are reported as
 * skipped unless the caller supplies deterministic prompts for them. The
 * memory fixture in this package is configured for all scenarios.
 */
export async function runRuntimeConformance(
  provider: RuntimeProvider, options: RuntimeConformanceOptions,
): Promise<RuntimeConformanceReport> {
  const checks: RuntimeConformanceCheck[] = []
  const timeoutMs = options.timeoutMs ?? 2_000
  const add = (name: string, status: RuntimeConformanceCheck['status'], detail?: string) => {
    checks.push(detail === undefined ? { name, status } : { name, status, detail })
  }
  const run = async (name: string, body: () => Promise<void>): Promise<void> => {
    try {
      await body()
      add(name, 'passed')
    } catch (error) {
      add(name, 'failed', errorMessage(error))
    }
  }
  const call = <T>(promise: Promise<T>, label: string): Promise<T> => withTimeout(promise, timeoutMs, label)
  const textPrompt = options.prompts?.text ?? CONFORMANCE_PROMPTS.text
  const cancelPrompt = options.prompts?.cancel
  const approvalPrompt = options.prompts?.approval
  const approvalToolName = options.approvalToolName ?? 'fixture.read'
  const workingDirectory = options.workingDirectory
  const newId = (prefix: string) => `${prefix}-${randomUUID()}`
  const openRequest = (sessionId: string, policy: RuntimePermissionPolicy): RuntimeOpenRequest => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    kind: 'session.open',
    openId: newId('open'),
    presetId: PROPOSAL_RUNTIME_PRESET_ID,
    sessionId,
    workingDirectory,
    permissionPolicy: policy,
  })
  const openDoor = async (label: string, policy: RuntimePermissionPolicy): Promise<RuntimeDoor> => {
    const request = openRequest(newId(`conf-${label}`), policy)
    const door = await call(provider.open(request), `open ${label}`)
    const binding = parseRuntimeBinding(door.binding)
    assert.equal(binding.kind, 'runtime.binding')
    assert.equal(binding.presetId, PROPOSAL_RUNTIME_PRESET_ID)
    assert.equal(binding.sessionId, request.sessionId)
    assert.equal(binding.workingDirectory, workingDirectory)
    assert.deepEqual(binding.permissionPolicy, policy)
    assert.ok(binding.generation >= 1)
    assert.ok(binding.minCursor <= binding.headCursor)
    assert.equal(binding.headCursor, 0, `${label}: 新建绑定不应已有事件`)
    return door
  }
  const submit = (door: RuntimeDoor, prompt: string, commandId = newId('cmd-submit')): RuntimeSubmitCommand => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    kind: 'command.submit',
    commandId,
    sessionId: door.binding.sessionId,
    generation: door.binding.generation,
    prompt,
  })
  const cancel = (door: RuntimeDoor, commandId = newId('cmd-cancel')): RuntimeCancelCommand => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    kind: 'command.cancel',
    commandId,
    sessionId: door.binding.sessionId,
    generation: door.binding.generation,
  })
  const release = (door: RuntimeDoor, commandId = newId('cmd-release')): RuntimeReleaseCommand => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    kind: 'command.release',
    commandId,
    sessionId: door.binding.sessionId,
    generation: door.binding.generation,
  })
  const approvalDecision = (
    door: RuntimeDoor, turnId: string, approvalId: string, decision: 'approve' | 'deny',
    commandId = newId('cmd-approval'),
  ): RuntimeApprovalDecisionCommand => ({
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    kind: 'command.approval-decide',
    commandId,
    sessionId: door.binding.sessionId,
    generation: door.binding.generation,
    turnId,
    approvalId,
    decision,
  })
  const expectNoToolApproval = async (door: RuntimeDoor, prompt: string, label: string): Promise<void> => {
    const command = submit(door, prompt)
    const receipt = parseRuntimeReceipt(await call(door.submit(command), label))
    assert.equal(receipt.kind, 'command.submit')
    if (receipt.status === 'rejected') {
      assert.equal(receipt.code, 'permission-denied', `${label}: 对权限策略拒绝必须返回 permission-denied`)
      const binding = parseRuntimeBinding(door.binding)
      assert.equal(receipt.cursor, binding.headCursor, `${label}: 拒绝回执不得伴随事件或推进头游标`)
      // A typed rejection must also prove it did not secretly create work.
      // Release succeeds only without an active turn; its cursor and the
      // ahead-of-head check expose hidden events that the receipt omitted.
      const released = expectCompleted(parseRuntimeReceipt(
        await call(door.release(release(door)), `${label} release after permission refusal`),
      ))
      assert.equal(released.kind, 'command.release')
      assert.equal(released.generation, binding.generation)
      assert.equal(released.cursor, receipt.cursor, `${label}: 拒绝后不得存在隐藏 turn、审批或工具事件`)
      assert.throws(() => door.observe(receipt.cursor + 1), expectErrorCode('cursor-after-head'))
      return
    }
    assert.equal(receipt.status, 'accepted', `${label}: 权限不允许时只能拒绝或安全完成已接收的 turn，不能返回 ${receipt.status}`)
    // Stop as soon as a forbidden effect is visible. Waiting for quiescence
    // would merely time out on a provider that correctly waits for a Host
    // approval it should never have requested, obscuring the policy failure.
    const events = await collectUntil(door, receipt.cursor, observed =>
      observed.some(event => event.kind === 'session.quiescent' || event.kind === 'approval.requested'
        || event.kind === 'approval.resolved' || event.kind === 'tool.started'
        || event.kind === 'tool.completed' && event.outcome === 'completed'),
    timeoutMs, `${label} policy observation`)
    assert.equal(eventsOfKind(events, 'approval.requested').length, 0, `${label}: 不得为未授权工具发起 pending 审批`)
    assert.equal(eventsOfKind(events, 'approval.resolved').length, 0, `${label}: 不得产生未授权审批决定`)
    assert.equal(eventsOfKind(events, 'tool.started').length, 0, `${label}: 不得启动未授权工具`)
    for (const tool of eventsOfKind(events, 'tool.completed')) {
      assert.notEqual(tool.outcome, 'completed', `${label}: 不得把未授权工具报告为完成`)
    }
    assert.equal(eventsOfKind(events, 'session.quiescent').length, 1, `${label}: 已接收的安全路径必须明确静息`)
    assert.equal(eventsOfKind(events, 'turn.finished').length, 1, `${label}: 已接收 turn 必须明确结束`)
  }

  let capabilities: RuntimeCapabilities | null = null
  await run('capabilities: v1 handshake is explicit and honest', async () => {
    assert.equal(provider.protocolVersion, RUNTIME_PROTOCOL_VERSION, 'provider.protocolVersion 必须为 1')
    const value = parseRuntimeCapabilities(await call(provider.getCapabilities(), 'getCapabilities'))
    assert.equal(value.protocolVersion, RUNTIME_PROTOCOL_VERSION)
    assert.deepEqual(value.presetIds, [PROPOSAL_RUNTIME_PRESET_ID])
    assert.equal(value.features.resume, true, 'v1 必须支持恢复')
    assert.equal(value.features.cancel, true, 'v1 必须支持取消')
    assert.ok(value.limits.maxPromptChars >= 1)
    capabilities = value
  })
  if (capabilities === null) {
    return { providerId: null, passed: false, checks }
  }
  const caps = capabilities as RuntimeCapabilities
  const providerId = caps.providerId
  const policyDisabled: RuntimePermissionPolicy = { toolPolicy: 'disabled' }

  await run('open: fresh binding, lost-reply retry and one-owner conflict', async () => {
    const request = openRequest(newId('conf-open'), policyDisabled)
    let loseReply = true
    let originalBinding: RuntimeBinding | undefined
    const observedOpen = async (): Promise<RuntimeDoor> => {
      const door = await call(provider.open(request), 'open')
      originalBinding = parseRuntimeBinding(door.binding)
      if (loseReply) {
        loseReply = false
        throw new Error('simulated transport loss after provider.open issued the binding')
      }
      return door
    }
    await assert.rejects(() => call(observedOpen(), 'lost open reply'), /simulated transport loss/)
    assert.ok(originalBinding, '首次 open 已在 provider 内签发绑定，仅回复丢失')
    // Retrying the stable request ID with reordered JSON keys must return the
    // original binding without advancing its generation.
    const reordered = Object.fromEntries(Object.entries(request).reverse()) as unknown as RuntimeOpenRequest
    const door = await call(provider.open(reordered), 'open retry')
    const binding = parseRuntimeBinding(door.binding)
    assert.deepEqual(binding, originalBinding, '同一 openId 和载荷重试必须返回原绑定')
    assert.equal(binding.providerId, providerId)
    assert.equal(binding.generation, 1)
    assert.equal(binding.minCursor, 0, 'v1 基线要求完整重放；部分保留需另行协议扩展')
    assert.equal(binding.headCursor, 0)
    assert.equal(typeof binding.resumeRef, 'string')
    assert.ok(binding.resumeRef.length > 0)
    assert.notEqual(binding.resumeRef, binding.sessionId, '恢复引用应与公开会话标识分开')
    assert.throws(() => door.observe(binding.headCursor + 1), expectErrorCode('cursor-after-head'))
    await assert.rejects(
      () => call(provider.open({ ...request, workingDirectory: `${workingDirectory}-different` }), 'open id reused'),
      expectErrorCode('open-id-reused'),
    )
    await assert.rejects(
      () => call(provider.open(openRequest(request.sessionId, policyDisabled)), 'new open id for same session'),
      expectErrorCode('session-exists'),
    )
  })

  await run('text turn: structured stream, once-only completion and contiguous cursor', async () => {
    const door = await openDoor('text', policyDisabled)
    const binding = door.binding
    const receipt = expectAccepted(parseRuntimeReceipt(await call(door.submit(submit(door, textPrompt)), 'submit text')))
    assert.equal(receipt.kind, 'command.submit')
    assert.equal(receipt.sessionId, binding.sessionId)
    assert.equal(receipt.generation, binding.generation)
    assert.equal(receipt.cursor, binding.headCursor)
    assert.ok(receipt.turnId !== undefined, 'accepted submit 必须标识 turnId')
    const events = await collectUntilQuiescent(door, receipt.cursor, timeoutMs, 'text turn')
    assert.equal(events[0]?.kind, 'turn.started', '首事件应为 turn.started')
    assert.equal(events.at(-1)?.kind, 'session.quiescent', '结束后必须有静息事件')
    for (const event of events) assert.equal(event.generation, binding.generation)
    const started = eventsOfKind(events, 'turn.started')
    assert.equal(started.length, 1)
    assert.equal(started[0]?.turnId, receipt.turnId)
    assert.equal(started[0]?.submitCommandId, receipt.commandId)
    const deltas = eventsOfKind(events, 'text.delta')
    const completed = eventsOfKind(events, 'text.completed')
    assert.ok(deltas.length > 0, '完成的纯文本轮次应至少有一个 text.delta')
    assert.equal(completed.length, 1, '纯文本轮次应恰好有一个 text.completed')
    assert.equal(completed[0]?.turnId, receipt.turnId)
    assert.equal(deltas.map(event => event.delta).join(''), completed[0]?.text, '文本增量拼接必须等于完成文本')
    const finished = eventsOfKind(events, 'turn.finished')
    assert.equal(finished.length, 1)
    assert.equal(finished[0]?.turnId, receipt.turnId)
    assert.equal(finished[0]?.outcome, 'completed')
    assert.equal(eventsOfKind(events, 'tool.started').length, 0, 'disabled 策略不得启动工具')
    assert.equal(eventsOfKind(events, 'tool.completed').length, 0, 'disabled 策略不得产生工具结果')
    assert.equal(eventsOfKind(events, 'approval.requested').length, 0, 'disabled 策略不得请求审批')
    assert.ok(events.indexOf(completed[0]!) < events.indexOf(finished[0]!), 'text.completed 必须先于 turn.finished')
    assert.ok(events.indexOf(finished[0]!) < events.length - 1, 'turn.finished 后仍需 session.quiescent')
    assert.throws(() => door.observe((events.at(-1)?.seq ?? 0) + 1), expectErrorCode('cursor-after-head'))
  })

  await run('idempotency: retry returns the first receipt and a different payload is refused', async () => {
    const door = await openDoor('idempotent', policyDisabled)
    const command = submit(door, textPrompt)
    const first = expectAccepted(parseRuntimeReceipt(await call(door.submit(command), 'first submit')))
    const duplicate = expectAccepted(parseRuntimeReceipt(await call(door.submit(structuredClone(command)), 'duplicate submit')))
    assert.deepEqual(duplicate, first, '相同 commandId 与载荷必须返回完全相同的 accepted 回执')
    expectRejected(parseRuntimeReceipt(await call(door.submit({ ...command, prompt: `${textPrompt} changed` }), 'conflicting submit')), 'command-id-reused')
    const events = await collectUntilQuiescent(door, first.cursor, timeoutMs, 'idempotent turn')
    assert.equal(eventsOfKind(events, 'turn.started').length, 1, '重复提交不得创建第二个 turn')
    assert.equal(eventsOfKind(events, 'turn.finished').length, 1)
    expectRejected(parseRuntimeReceipt(await call(door.cancel(cancel(door)), 'cancel idle')), 'no-active-turn')
  })

  await run('lost reply: same commandId may be retried without executing again', async () => {
    const door = await openDoor('lost-reply', policyDisabled)
    const command = submit(door, textPrompt)
    let dropOnce = true
    const submission = async (input: RuntimeSubmitCommand): Promise<RuntimeCommandReceipt> => {
      const receipt = await door.submit(input)
      if (dropOnce) {
        dropOnce = false
        throw new Error('simulated transport loss after runtime acceptance')
      }
      return receipt
    }
    await assert.rejects(() => call(submission(command), 'lost submit reply'))
    assert.equal(dropOnce, false)
    const retry = expectAccepted(parseRuntimeReceipt(await call(door.submit(command), 'submit retry')))
    assert.equal(retry.commandId, command.commandId)
    const events = await collectUntilQuiescent(door, retry.cursor, timeoutMs, 'lost reply retry')
    assert.equal(eventsOfKind(events, 'turn.started').length, 1)
    assert.equal(eventsOfKind(events, 'turn.started')[0]?.submitCommandId, command.commandId)
    assert.equal(eventsOfKind(events, 'turn.finished').length, 1)
    assert.equal(eventsOfKind(events, 'turn.finished')[0]?.outcome, 'completed')
  })

  if (cancelPrompt === undefined) {
    add('cancel: acknowledgement is not quiescence', 'skipped', '未提供确定会保持运行的 prompts.cancel；不能伪造取消场景')
  } else {
    await run('cancel: one active turn, receipt is not quiescence, only explicit idle proof follows', async () => {
      const door = await openDoor('cancel', policyDisabled)
      const command = submit(door, cancelPrompt)
      const accepted = expectAccepted(parseRuntimeReceipt(await call(door.submit(command), 'submit held turn')))
      const prefix = await collectUntil(door, accepted.cursor, events => events.some(event => event.kind === 'turn.started'),
        timeoutMs, 'held turn started')
      const turn = eventsOfKind(prefix, 'turn.started')[0]
      assert.ok(turn)
      assert.equal(turn.turnId, accepted.turnId)
      assert.equal(eventsOfKind(prefix, 'tool.started').length, 0, 'disabled 策略不得启动工具')
      assert.equal(eventsOfKind(prefix, 'approval.requested').length, 0, 'disabled 策略不得请求审批')
      expectRejected(parseRuntimeReceipt(await call(door.submit(submit(door, textPrompt)), 'overlap submit')), 'turn-active')
      const duplicate = expectAccepted(parseRuntimeReceipt(await call(door.submit(command), 'duplicate held submit')))
      assert.deepEqual(duplicate, accepted, 'turn 进行中重试同一提交仍须返回首次 accepted 回执')
      expectRejected(parseRuntimeReceipt(await call(door.release(release(door)), 'release active')), 'not-quiescent')
      const cancelCommand = cancel(door)
      const cancellation = expectAccepted(parseRuntimeReceipt(await call(door.cancel(cancelCommand), 'cancel active')))
      assert.equal(cancellation.status, 'accepted')
      assert.notEqual(cancellation.status, 'completed')
      const rest = await collectUntilQuiescent(door, cancellation.cursor, timeoutMs, 'cancel quiescence')
      const observed = eventsOfKind(rest, 'cancel.observed')
      assert.equal(observed.length, 1, '取消确认必须明确可观察')
      assert.equal(observed[0]?.cancelCommandId, cancelCommand.commandId)
      assert.equal(observed[0]?.turnId, accepted.turnId)
      const finished = eventsOfKind(rest, 'turn.finished')
      assert.equal(finished.length, 1)
      assert.equal(finished[0]?.turnId, accepted.turnId)
      assert.equal(finished[0]?.outcome, 'cancelled')
      assert.equal(eventsOfKind(rest, 'session.quiescent').length, 1)
      assert.equal(eventsOfKind(rest, 'turn.started').length, 0, '取消不得启动新 turn')
      const releaseAgain = expectCompleted(parseRuntimeReceipt(await call(door.release(release(door)), 'release after cancel')))
      assert.equal(releaseAgain.cursor, rest.at(-1)?.seq)
    })
  }

  if (!caps.features.toolApproval) {
    add('approval refusal: no tool starts before a matching decision', 'skipped', 'provider 声明不支持工具审批')
  } else if (approvalPrompt === undefined) {
    add('approval refusal: no tool starts before a matching decision', 'skipped', '未提供会触发待审批工具的 prompts.approval；不能把纯文本当作审批测试')
  } else {
    await run('approval refusal: generation-bound decision, zero tool.started and one resolution', async () => {
      const policy: RuntimePermissionPolicy = { toolPolicy: 'approval-required', allowedTools: [approvalToolName] }
      const door = await openDoor('approval', policy)
      const submitCommand = submit(door, approvalPrompt)
      const accepted = expectAccepted(parseRuntimeReceipt(await call(door.submit(submitCommand), 'submit approval turn')))
      const prefix = await collectUntil(door, accepted.cursor,
        events => events.some(event => event.kind === 'approval.requested'), timeoutMs, 'approval requested')
      const requested = eventsOfKind(prefix, 'approval.requested')
      assert.equal(requested.length, 1)
      const request = requested[0]!
      assert.equal(request.turnId, accepted.turnId)
      assert.equal(request.toolName, approvalToolName)
      assert.equal(request.generation, door.binding.generation)
      assert.equal(eventsOfKind(prefix, 'tool.started').length, 0, '审批获准前不得产生 tool.started')
      const wrongGeneration: RuntimeApprovalDecisionCommand = {
        ...approvalDecision(door, accepted.turnId!, request.approvalId, 'approve'),
        generation: door.binding.generation + 1,
      }
      const stale = expectRejected(parseRuntimeReceipt(await call(door.decideApproval(wrongGeneration), 'stale approval')), 'stale-generation')
      assert.equal(stale.kind, 'command.approval-decide')
      const wrongTurn = approvalDecision(door, newId('wrong-turn'), request.approvalId, 'approve')
      const wrongTurnReceipt = expectRejected(
        parseRuntimeReceipt(await call(door.decideApproval(wrongTurn), 'wrong-turn approval')), 'approval-not-found',
      )
      assert.equal(wrongTurnReceipt.kind, 'command.approval-decide')
      assert.equal(wrongTurnReceipt.generation, door.binding.generation)
      const deny = approvalDecision(door, accepted.turnId!, request.approvalId, 'deny')
      const acceptedDecision = expectAccepted(parseRuntimeReceipt(await call(door.decideApproval(deny), 'deny approval decision')))
      assert.equal(acceptedDecision.turnId, accepted.turnId)
      const duplicate = expectAccepted(parseRuntimeReceipt(await call(door.decideApproval(structuredClone(deny)), 'duplicate deny decision')))
      assert.deepEqual(duplicate, acceptedDecision, '同一审批决定重试不得再作一次决定')
      // Observe the whole suffix after approval.requested. Starting after the
      // decision receipt would miss any premature tool.started emitted between
      // the request and the Host's denial decision.
      const rest = await collectUntilQuiescent(door, request.seq, timeoutMs, 'approval denial completion')
      const resolved = eventsOfKind(rest, 'approval.resolved')
      assert.equal(resolved.length, 1)
      assert.equal(resolved[0]?.approvalId, request.approvalId)
      assert.equal(resolved[0]?.turnId, accepted.turnId)
      assert.equal(resolved[0]?.generation, door.binding.generation)
      assert.equal(resolved[0]?.decision, 'denied')
      assert.equal(resolved[0]?.decisionCommandId, deny.commandId)
      assert.equal(eventsOfKind(rest, 'tool.started').length, 0, '拒绝审批后绝不得出现该工具的执行开始')
      const completed = eventsOfKind(rest, 'tool.completed')
      assert.equal(completed.length, 1)
      assert.equal(completed[0]?.toolCallId, request.toolCallId)
      assert.equal(completed[0]?.outcome, 'denied')
      const finished = eventsOfKind(rest, 'turn.finished')
      assert.equal(finished.length, 1)
      assert.equal(finished[0]?.turnId, accepted.turnId)
      assert.ok(finished[0]?.outcome === 'completed' || finished[0]?.outcome === 'failed')
      assert.equal(eventsOfKind(rest, 'session.quiescent').length, 1)
    })
  }

  if (!caps.features.toolApproval || approvalPrompt === undefined) {
    add('permission policy: disabled and unlisted tools fail closed without pending approval', 'skipped',
      '需要声明 toolApproval 且提供会触发真实工具请求的 prompts.approval，才能验证策略阻断')
  } else {
    await run('permission policy: disabled and unlisted tools fail closed without pending approval', async () => {
      const disabledDoor = await openDoor('policy-disabled', policyDisabled)
      await expectNoToolApproval(disabledDoor, approvalPrompt, 'disabled policy')
      const unlisted = approvalToolName === 'not.allowed.fixture' ? 'other.allowed.fixture' : 'not.allowed.fixture'
      const mismatchDoor = await openDoor('policy-unlisted', { toolPolicy: 'approval-required', allowedTools: [unlisted] })
      await expectNoToolApproval(mismatchDoor, approvalPrompt, 'allowlist miss')
    })
  }

  await run('release and resume: CAS fencing, history continuity and explicit new generation', async () => {
    const door = await openDoor('renew', policyDisabled)
    const oldBinding = parseRuntimeBinding(door.binding)
    const first = expectAccepted(parseRuntimeReceipt(await call(door.submit(submit(door, textPrompt)), 'submit before release')))
    const firstEvents = await collectUntilQuiescent(door, first.cursor, timeoutMs, 'turn before release')
    const lastSeq = firstEvents.at(-1)?.seq
    assert.ok(lastSeq !== undefined)
    const releaseCommand = release(door)
    const released = expectCompleted(parseRuntimeReceipt(await call(door.release(releaseCommand), 'release quiescent')))
    assert.equal(released.cursor, lastSeq)
    const releasedRetry = expectCompleted(parseRuntimeReceipt(await call(door.release(structuredClone(releaseCommand)), 'retry release')))
    assert.deepEqual(releasedRetry, released, 'release 回执重试必须返回首次 completed 回执')
    const staleSubmit = submit(door, textPrompt)
    const staleCancel = cancel(door)
    const staleRelease = release(door)
    const staleApproval = approvalDecision(door, 'turn-never-existed', 'approval-never-existed', 'approve')
    for (const command of [staleSubmit, staleCancel, staleRelease, staleApproval]) {
      const action = async (): Promise<RuntimeCommandReceipt> => {
        switch (command.kind) {
          case 'command.submit': return door.submit(command)
          case 'command.cancel': return door.cancel(command)
          case 'command.release': return door.release(command)
          case 'command.approval-decide': return door.decideApproval(command)
        }
      }
      expectRejected(parseRuntimeReceipt(await call(action(), `stale ${command.kind}`)), 'stale-generation')
    }
    const resume: RuntimeResumeRequest = {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      kind: 'session.resume',
      presetId: PROPOSAL_RUNTIME_PRESET_ID,
      sessionId: oldBinding.sessionId,
      workingDirectory: oldBinding.workingDirectory,
      permissionPolicy: oldBinding.permissionPolicy,
      resumeRef: oldBinding.resumeRef,
      expectedGeneration: oldBinding.generation,
    }
    // Wrong recovery material must fail before consuming a generation.
    await assert.rejects(() => call(provider.resume({ ...resume, resumeRef: `${resume.resumeRef}-wrong` }), 'bad resume ref'),
      expectErrorCode('resume-mismatch'))
    const nextDoor = await call(provider.resume(resume), 'resume')
    const nextBinding = parseRuntimeBinding(nextDoor.binding)
    assert.equal(nextBinding.sessionId, oldBinding.sessionId)
    assert.equal(nextBinding.generation, oldBinding.generation + 1)
    assert.equal(nextBinding.headCursor, lastSeq, '恢复绑定的头游标不得漏掉或重编号原历史')
    assert.equal(nextBinding.providerId, providerId)
    await assert.rejects(() => call(provider.resume(resume), 'concurrent/late resume'), expectErrorCode('stale-generation'))
    const staleThroughOldDoor = expectRejected(parseRuntimeReceipt(await call(door.submit(submit(door, textPrompt)), 'old door after resume')), 'stale-generation')
    assert.equal(staleThroughOldDoor.generation, oldBinding.generation)
    const secondCommand = submit(nextDoor, textPrompt)
    const second = expectAccepted(parseRuntimeReceipt(await call(nextDoor.submit(secondCommand), 'submit new generation')))
    assert.equal(second.generation, nextBinding.generation)
    assert.equal(second.cursor, lastSeq)
    const secondEvents = await collectUntilQuiescent(nextDoor, second.cursor, timeoutMs, 'second generation turn')
    assert.equal(secondEvents[0]?.seq, lastSeq + 1, '恢复后的事件序号必须延续原会话')
    assert.equal(secondEvents[0]?.kind, 'turn.started')
    for (const event of secondEvents) assert.equal(event.generation, nextBinding.generation)
    assert.equal(eventsOfKind(secondEvents, 'turn.finished').length, 1)
    assert.equal(eventsOfKind(secondEvents, 'turn.finished')[0]?.outcome, 'completed')
    const finalRelease = expectCompleted(parseRuntimeReceipt(await call(nextDoor.release(release(nextDoor)), 'release next generation')))
    assert.equal(finalRelease.generation, nextBinding.generation)
    const oldStillFenced = expectRejected(parseRuntimeReceipt(await call(door.submit(submit(door, textPrompt)), 'old door after new release')), 'stale-generation')
    assert.equal(oldStillFenced.generation, oldBinding.generation)
  })

  return { providerId, passed: checks.every(check => check.status !== 'failed'), checks }
}
