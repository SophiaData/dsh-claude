import { describe, expect, it } from 'vitest'
import type { RuntimePermissionPolicy } from '../src/contract.ts'
import {
  ClaudeAdapterError,
  ClaudeSessionAdapter,
  type ClaudeAdapterOptions,
  type ClaudeCancelTimers,
} from '../src/claude/adapter.ts'
import type {
  ClaudeCommand,
  ClaudeCommandReceipt,
  ClaudeEvent,
  ClaudeSessionRef,
  ClaudeWriteAuthority,
} from '../src/claude/port.ts'
import { ClaudeRedactor } from '../src/claude/mapper.ts'
import {
  FakeClaudeTransport,
  claudeAssistantText,
  claudeAssistantToolUse,
  claudeInit,
  claudeResultError,
  claudeResultSuccess,
  claudeStreamMessageStart,
  claudeStreamMessageStop,
  claudeTextDelta,
  claudeToolResult,
  type FakeClaudeBehavior,
  type FakeClaudeSession,
} from './claude-fake-transport.ts'

const CWD = 'C:\\fixture\\workspace'
const disabled: RuntimePermissionPolicy = { toolPolicy: 'disabled' }
const allowRead: RuntimePermissionPolicy = { toolPolicy: 'approval-required', allowedTools: ['fixture.read'] }
type ExtraOptions = Partial<Pick<ClaudeAdapterOptions,
  'generation' | 'writeAuthority' | 'resume' | 'redactSecrets' | 'idFactory' | 'permissionPolicy'
  | 'workingDirectory' | 'cancelGraceMs' | 'timers'>>

/** Test-only shared single-writer authority; the real lease belongs to a Host. */
class FixtureWriteAuthority implements ClaudeWriteAuthority {
  #current: number

  constructor(current: number) { this.#current = current }

  isCurrent(generation: number): boolean { return generation === this.#current }

  grant(generation: number): void {
    if (!Number.isSafeInteger(generation) || generation <= this.#current) {
      throw new Error('fixture authority must advance monotonically')
    }
    this.#current = generation
  }
}

function manualTimers(): { timers: ClaudeCancelTimers; scheduled: Array<() => void> } {
  const scheduled: Array<() => void> = []
  return {
    scheduled,
    timers: {
      schedule(_delayMs, callback) {
        scheduled.push(callback)
        return () => { /* state guards make a stale callback inert */ }
      },
    },
  }
}

let commandCounter = 0
type SubmitCommand = Extract<ClaudeCommand, { kind: 'command.submit' }>
type DecideCommand = Extract<ClaudeCommand, { kind: 'command.approval-decide' }>
type CancelCommand = Extract<ClaudeCommand, { kind: 'command.cancel' }>
type ReleaseCommand = Extract<ClaudeCommand, { kind: 'command.release' }>
type Accepted = Extract<ClaudeCommandReceipt, { status: 'accepted' }>
type Completed = Extract<ClaudeCommandReceipt, { status: 'completed' }>
type Rejected = Extract<ClaudeCommandReceipt, { status: 'rejected' }>

function submitCommand(adapter: ClaudeSessionAdapter, prompt: string, commandId?: string): SubmitCommand {
  commandCounter += 1
  return { kind: 'command.submit', commandId: commandId ?? `cmd-submit-${commandCounter}`,
    generation: adapter.generation, prompt }
}

function decideCommand(
  adapter: ClaudeSessionAdapter, turnId: string, approvalId: string, decision: 'approve' | 'deny', commandId?: string,
): DecideCommand {
  commandCounter += 1
  return {
    kind: 'command.approval-decide', commandId: commandId ?? `cmd-approval-${commandCounter}`,
    generation: adapter.generation, turnId, approvalId, decision,
  }
}

function cancelCommand(adapter: ClaudeSessionAdapter, commandId?: string): CancelCommand {
  commandCounter += 1
  return { kind: 'command.cancel', commandId: commandId ?? `cmd-cancel-${commandCounter}`, generation: adapter.generation }
}

function releaseCommand(adapter: ClaudeSessionAdapter, commandId?: string): ReleaseCommand {
  commandCounter += 1
  return { kind: 'command.release', commandId: commandId ?? `cmd-release-${commandCounter}`, generation: adapter.generation }
}

function expectAccepted(receipt: ClaudeCommandReceipt): Accepted {
  expect(receipt.status).toBe('accepted')
  if (receipt.status !== 'accepted') throw new Error('expected accepted receipt')
  return receipt
}

function expectCompleted(receipt: ClaudeCommandReceipt): Completed {
  expect(receipt.status).toBe('completed')
  if (receipt.status !== 'completed') throw new Error('expected completed receipt')
  return receipt
}

function expectRejected(receipt: ClaudeCommandReceipt, code: Rejected['code']): Rejected {
  expect(receipt.status).toBe('rejected')
  if (receipt.status !== 'rejected') throw new Error('expected rejected receipt')
  expect(receipt.code).toBe(code)
  return receipt
}

function ofKind<K extends ClaudeEvent['kind']>(events: readonly ClaudeEvent[], kind: K):
Extract<ClaudeEvent, { kind: K }>[] {
  return events.filter((event): event is Extract<ClaudeEvent, { kind: K }> => event.kind === kind)
}

function deltaText(events: readonly ClaudeEvent[]): string {
  return ofKind(events, 'text-delta').map(event => event.delta).join('')
}

async function ticks(count = 4): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

async function eventually(check: () => boolean, label = 'condition'): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function start(
  behavior: FakeClaudeBehavior = {}, options: ExtraOptions = {},
): Promise<{ adapter: ClaudeSessionAdapter; transport: FakeClaudeTransport; session: FakeClaudeSession }> {
  const transport = new FakeClaudeTransport(behavior)
  let nextId = 0
  const generation = options.generation ?? 1
  const writeAuthority = options.writeAuthority ?? new FixtureWriteAuthority(generation)
  const adapter = await ClaudeSessionAdapter.start({
    transport, workingDirectory: CWD, permissionPolicy: disabled,
    idFactory: prefix => `${prefix}-${++nextId}`,
    generation,
    writeAuthority,
    ...options,
  })
  const session = transport.sessions[0]
  if (!session) throw new Error('fake transport did not create a session')
  return { adapter, transport, session }
}

describe('internal Claude adapter slice with a fake transport only', () => {
  it('maps init/text/result once, ignores duplicate and late frames, and quiesces only after confirmed exit', async () => {
    const { adapter, session } = await start()
    expect(adapter.phase).toBe('ready')
    expect(adapter.events).toEqual([{
      kind: 'session-ready', generation: 1, resumed: false,
      session: { sessionId: 'fake-sdk-session-1', workingDirectory: CWD, permissionPolicy: disabled },
    }])
    expect(adapter.sessionRef).toMatchObject({ sessionId: 'fake-sdk-session-1', workingDirectory: CWD })

    const prompt = 'Reply with a long streamed fixture acknowledgement.'
    const accepted = expectAccepted(await adapter.submit(submitCommand(adapter, prompt)))
    expect(accepted.turnId).toBeTruthy()
    expect(session.prompts).toEqual([prompt])
    expect(ofKind(adapter.events, 'turn-started')).toHaveLength(1)

    const first = 'A'.repeat(40)
    const second = 'B'.repeat(20)
    const final = first + second
    session.push(claudeStreamMessageStart('stream-message-start'))
    session.push(claudeTextDelta('partial-1', first))
    session.push(claudeTextDelta('partial-1', first))
    session.push(claudeAssistantText('assistant-1', final))
    session.push(claudeAssistantText('assistant-2', final))
    session.push(claudeTextDelta('partial-subagent', 'subagent text must be ignored', 'parent-tool'))
    session.push(claudeTextDelta('partial-2', second))
    session.push(claudeStreamMessageStop('stream-message-stop'))
    await eventually(() => deltaText(adapter.events).length > 0, 'streamed text delta')
    expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
    expect(ofKind(adapter.events, 'text-delta').length).toBeGreaterThan(0)
    expect(ofKind(adapter.events, 'text-delta').length).toBeLessThan(final.length)

    session.push(claudeResultSuccess('result-1', final))
    session.push(claudeResultSuccess('result-duplicate', 'DIFFERENT FINAL MUST BE IGNORED'))
    session.push(claudeTextDelta('partial-late', 'LATE STREAM MUST BE IGNORED '.repeat(3)))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1, 'normal turn finish')
    expect(deltaText(adapter.events)).toBe(final)
    expect(ofKind(adapter.events, 'turn-started')).toHaveLength(1)
    expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
      kind: 'turn-finished', generation: 1, turnId: accepted.turnId, outcome: 'completed',
    }])
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)

    const release = releaseCommand(adapter)
    const completed = expectCompleted(await adapter.release(release))
    expect(completed.generation).toBe(1)
    expect(session.closeCalls).toBe(1)
    await adapter.waitForQuiescence()
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    expect(adapter.events.at(-1)?.kind).toBe('quiescent')
    expect(await adapter.release(release)).toEqual(completed)
    expectRejected(await adapter.submit(submitCommand(adapter, 'after release')), 'released')
    expect(session.prompts).toHaveLength(1)
  })

  it('requires approval for a listed tool, starts it once after approval, and ignores duplicate results', async () => {
    const { adapter, session } = await start({}, { permissionPolicy: allowRead })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Use the fixture read tool.')))
    const turnId = submitted.turnId
    expect(turnId).toBeTruthy()

    session.push(claudeAssistantToolUse('assistant-tool', 'tool-read-1', 'fixture.read'))
    await ticks()
    expect(ofKind(adapter.events, 'approval-requested')).toHaveLength(0)
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)

    const firstPermission = session.requestPermission('fixture.read', 'tool-read-1', {
      path: '/fixture/fake', authorization: 'Bearer fakeInputTokenMustNotAppear',
    })
    const duplicatePermission = session.requestPermission('fixture.read', 'tool-read-1')
    await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1, 'approval request')
    const request = ofKind(adapter.events, 'approval-requested')[0]!
    expect(request.turnId).toBe(turnId)
    expect(request.toolName).toBe('fixture.read')
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    expect(JSON.stringify(adapter.events)).not.toContain('fakeInputTokenMustNotAppear')

    const wrongTurn = decideCommand(adapter, 'wrong-turn', request.approvalId, 'approve')
    expectRejected(await adapter.decideApproval(wrongTurn), 'approval-not-found')
    expect(ofKind(adapter.events, 'approval-resolved')).toHaveLength(0)

    const approve = decideCommand(adapter, turnId!, request.approvalId, 'approve')
    const firstDecision = expectAccepted(await adapter.decideApproval(approve))
    expect(firstDecision.turnId).toBe(turnId)
    expect(await adapter.decideApproval(approve)).toEqual(firstDecision)
    expectRejected(await adapter.decideApproval({ ...approve, decision: 'deny' }), 'command-id-reused')
    expectRejected(await adapter.decideApproval(decideCommand(adapter, turnId!, request.approvalId, 'deny')),
      'approval-already-resolved')
    expect(await firstPermission).toEqual({ behavior: 'allow' })
    expect(await duplicatePermission).toEqual({ behavior: 'allow' })
    expect(ofKind(adapter.events, 'approval-requested')).toHaveLength(1)
    expect(ofKind(adapter.events, 'approval-resolved')).toEqual([{
      kind: 'approval-resolved', generation: 1, turnId, approvalId: request.approvalId,
      decision: 'approved', decisionCommandId: approve.commandId,
    }])
    expect(ofKind(adapter.events, 'tool-started')).toEqual([{
      kind: 'tool-started', generation: 1, turnId, toolUseId: 'tool-read-1', toolName: 'fixture.read',
    }])

    session.push(claudeToolResult('tool-read-1', false, 'fake result Bearer fakeToolResultMustNotAppear'))
    await eventually(() => ofKind(adapter.events, 'tool-completed').length === 1, 'completed tool result')
    expect(ofKind(adapter.events, 'tool-completed')[0]).toMatchObject({
      toolUseId: 'tool-read-1', outcome: 'completed',
    })
    session.push(claudeToolResult('tool-read-1', true, 'duplicate late tool result'))
    await ticks()
    expect(ofKind(adapter.events, 'tool-completed')).toHaveLength(1)
    expect(JSON.stringify(adapter.events)).not.toContain('fakeToolResultMustNotAppear')

    session.push(claudeResultSuccess('result', 'Tool finished cleanly.'))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1, 'approved turn finish')
    expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed', turnId })
    expect(deltaText(adapter.events)).toBe('Tool finished cleanly.')
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('denies disabled and unlisted tool requests before pending approval or tool.started', async () => {
    const cases: Array<{ policy: RuntimePermissionPolicy; toolName: string }> = [
      { policy: disabled, toolName: 'fixture.read' },
      { policy: allowRead, toolName: 'fixture.write' },
    ]
    for (const [index, { policy, toolName }] of cases.entries()) {
      const { adapter, session } = await start({}, { permissionPolicy: policy })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Try a forbidden tool.')))
      const toolUseId = `tool-denied-${index}`
      const denied = await session.requestPermission(toolName, toolUseId, { token: 'fakeSecretInput' })
      expect(denied).toMatchObject({ behavior: 'deny' })
      expect((await session.requestPermission(toolName, toolUseId))).toMatchObject({ behavior: 'deny' })
      await ticks()
      expect(ofKind(adapter.events, 'approval-requested')).toHaveLength(0)
      expect(ofKind(adapter.events, 'approval-resolved')).toHaveLength(0)
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'tool-completed')).toEqual([{
        kind: 'tool-completed', generation: 1, turnId: submitted.turnId, toolUseId, outcome: 'denied',
      }])
      session.push(claudeToolResult(toolUseId, false, 'forged success from denied tool'))
      await ticks()
      expect(ofKind(adapter.events, 'tool-completed')).toHaveLength(1)
      session.push(claudeResultSuccess('result', 'The tool was denied by policy.'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1, 'policy-safe turn finish')
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed' })
      expect(deltaText(adapter.events)).toBe('The tool was denied by policy.')
      expect(JSON.stringify(adapter.events)).not.toContain('fakeSecretInput')
      expectCompleted(await adapter.release(releaseCommand(adapter)))
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    }
  })

  it('never starts a tool for denied or expired approval and refuses late decisions', async () => {
    {
      const { adapter, session } = await start({}, { permissionPolicy: allowRead })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Request a read then deny.')))
      const pending = session.requestPermission('fixture.read', 'tool-deny-1')
      await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
      const request = ofKind(adapter.events, 'approval-requested')[0]!
      const deny = decideCommand(adapter, submitted.turnId!, request.approvalId, 'deny')
      expectAccepted(await adapter.decideApproval(deny))
      expect(await pending).toMatchObject({ behavior: 'deny' })
      await ticks()
      expect(ofKind(adapter.events, 'approval-resolved')).toEqual([{
        kind: 'approval-resolved', generation: 1, turnId: submitted.turnId, approvalId: request.approvalId,
        decision: 'denied', decisionCommandId: deny.commandId,
      }])
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'tool-completed')).toEqual([{
        kind: 'tool-completed', generation: 1, turnId: submitted.turnId,
        toolUseId: 'tool-deny-1', outcome: 'denied',
      }])
      expectRejected(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, request.approvalId, 'approve')),
        'approval-already-resolved')
      session.push(claudeToolResult('tool-deny-1', false, 'cannot become a completed result'))
      await ticks()
      expect(ofKind(adapter.events, 'tool-completed')).toHaveLength(1)
      session.push(claudeResultError('result-denied'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'failed' })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
    {
      const { adapter, session } = await start({}, { permissionPolicy: allowRead })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Request a read then expire.')))
      const pending = session.requestPermission('fixture.read', 'tool-expire-1')
      await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
      const request = ofKind(adapter.events, 'approval-requested')[0]!
      adapter.expireApproval(request.approvalId)
      expect(await pending).toMatchObject({ behavior: 'deny' })
      expect(() => adapter.expireApproval(request.approvalId)).toThrowError('该审批已决定')
      await ticks()
      expect(ofKind(adapter.events, 'approval-resolved')).toEqual([{
        kind: 'approval-resolved', generation: 1, turnId: submitted.turnId, approvalId: request.approvalId,
        decision: 'expired',
      }])
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'tool-completed')[0]).toMatchObject({ outcome: 'denied' })
      expectRejected(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, request.approvalId, 'approve')),
        'approval-already-resolved')
      session.push(claudeResultError('result-expired'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'failed' })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
  })

  it('acknowledges cancel during pending approval without claiming quiescence before process exit', async () => {
    const { adapter, session } = await start({}, { permissionPolicy: allowRead })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Request a read then cancel.')))
    const pending = session.requestPermission('fixture.read', 'tool-cancel-pending')
    await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
    const request = ofKind(adapter.events, 'approval-requested')[0]!
    const cancel = cancelCommand(adapter)
    const receipt = expectAccepted(await adapter.cancel(cancel))
    expect(receipt.turnId).toBe(submitted.turnId)
    expect(await pending).toMatchObject({ behavior: 'deny' })
    await ticks()
    expect(ofKind(adapter.events, 'cancel-observed')).toEqual([{
      kind: 'cancel-observed', generation: 1, turnId: submitted.turnId, cancelCommandId: cancel.commandId,
    }])
    expect(ofKind(adapter.events, 'approval-resolved')[0]).toEqual({
      kind: 'approval-resolved', generation: 1, turnId: submitted.turnId, approvalId: request.approvalId,
      decision: 'cancelled',
    })
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    expect(ofKind(adapter.events, 'tool-completed')).toMatchObject([{ outcome: 'cancelled', toolUseId: 'tool-cancel-pending' }])
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
    await eventually(() => session.interruptCalls === 1, 'interrupt invocation')
    expect(await adapter.cancel(cancel)).toEqual(receipt)
    expectRejected(await adapter.cancel(cancelCommand(adapter)), 'cancellation-pending')
    await ticks()
    expect(session.interruptCalls).toBe(1)
    expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')
    session.push(claudeResultError('result-after-cancel'))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
    expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'cancelled' })
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    expectCompleted(await adapter.release(releaseCommand(adapter)))
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
  })

  it('cancel during running tool never synthesizes completed; exit produces unknown tool outcome then quiescence', async () => {
    const { adapter, session } = await start({}, { permissionPolicy: allowRead })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Approve a running read then cancel.')))
    const pending = session.requestPermission('fixture.read', 'tool-running-1')
    await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
    const request = ofKind(adapter.events, 'approval-requested')[0]!
    expectAccepted(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, request.approvalId, 'approve')))
    expect(await pending).toEqual({ behavior: 'allow' })
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(1)
    const cancel = cancelCommand(adapter)
    expectAccepted(await adapter.cancel(cancel))
    await ticks()
    expect(ofKind(adapter.events, 'cancel-observed')).toHaveLength(1)
    expect(ofKind(adapter.events, 'tool-completed')).toHaveLength(0)
    expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    await eventually(() => session.interruptCalls === 1, 'interrupt invocation')
    expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')
    session.finish('exited')
    await adapter.waitForQuiescence()
    expect(ofKind(adapter.events, 'tool-completed')).toEqual([{
      kind: 'tool-completed', generation: 1, turnId: submitted.turnId,
      toolUseId: 'tool-running-1', outcome: 'outcome-unknown',
    }])
    expect(ofKind(adapter.events, 'tool-completed').some(event => event.outcome === 'completed')).toBe(false)
    expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'cancelled' })
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('loses the stream after an accepted submit: no quiescence without exit evidence and no auto replay', async () => {
    {
      const { adapter, session } = await start()
      const command = submitCommand(adapter, 'Accepted work whose result will be lost.')
      const accepted = expectAccepted(await adapter.submit(command))
      session.push(claudeStreamMessageStart('partial-before-loss-start'))
      session.push(claudeTextDelta('partial-before-loss', 'A'.repeat(40)))
      await eventually(() => ofKind(adapter.events, 'text-delta').length > 0)
      session.failStream(new Error('Bearer fakeTransportErrorMustNotLeak'))
      await eventually(() => adapter.phase === 'disconnected', 'reader loss')
      expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')
      session.resolveExit('exited')
      await adapter.waitForQuiescence()
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: accepted.turnId, outcome: 'outcome-unknown',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      expect(JSON.stringify(adapter.events)).not.toContain('fakeTransportErrorMustNotLeak')
      // Retrying the same command returns its original accepted receipt but
      // never re-submits; fresh work is refused after the confirmed exit.
      expect(await adapter.submit(command)).toEqual(accepted)
      expect(session.prompts).toHaveLength(1)
      expectRejected(await adapter.submit(submitCommand(adapter, 'new work after loss')), 'not-connected')
      expect(session.prompts).toHaveLength(1)
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
    {
      const { adapter, session } = await start()
      const accepted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Work ending with unknown exit evidence.')))
      session.failStream(new Error('fake socket loss'))
      session.resolveExit('unknown')
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1, 'unknown-exit turn finish')
      expect(ofKind(adapter.events, 'turn-finished')[0]).toEqual({
        kind: 'turn-finished', generation: 1, turnId: accepted.turnId, outcome: 'outcome-unknown',
      })
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expect(adapter.phase).toBe('disconnected')
      const release = await adapter.release(releaseCommand(adapter))
      expect(release).toMatchObject({ status: 'outcome-unknown', reason: 'completion-unknown' })
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expectRejected(await adapter.submit(submitCommand(adapter, 'another submission')), 'unresolved-outcome')
      // Unknown exit is terminal. Waiting must settle as unknown rather than
      // hang forever, and a later terminate must not invent quiescence.
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await expect(adapter.waitForQuiescence()).rejects.toMatchObject({
        name: 'ClaudeAdapterError', code: 'quiescence-unknown',
      })
      expect(await adapter.terminate()).toEqual({ status: 'cleanup-unknown' })
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    }
  })

  it('refuses disconnected sends and treats an uncertain send result as outcome-unknown without retry', async () => {
    {
      const { adapter, session } = await start()
      session.finish('exited')
      await adapter.waitForQuiescence()
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      expectRejected(await adapter.submit(submitCommand(adapter, 'must not be sent')), 'not-connected')
      expect(session.prompts).toHaveLength(0)
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
    {
      const { adapter, session } = await start({
        onSubmit: async () => { throw new Error('Bearer fakeSubmitErrorMustNotLeak') },
      })
      const command = submitCommand(adapter, 'Delivery result cannot be proven.')
      const first = await adapter.submit(command)
      expect(first).toEqual({
        commandId: command.commandId, generation: 1, status: 'outcome-unknown', reason: 'acceptance-unknown',
      })
      expect(session.prompts).toEqual([command.prompt])
      expect(adapter.events.map(event => event.kind)).toEqual(['session-ready'])
      expect(await adapter.submit(command)).toEqual(first)
      expect(session.prompts).toHaveLength(1)
      expectRejected(await adapter.submit(submitCommand(adapter, 'new work')), 'unresolved-outcome')
      expectRejected(await adapter.cancel(cancelCommand(adapter)), 'unresolved-outcome')
      expectRejected(await adapter.release(releaseCommand(adapter)), 'unresolved-outcome')
      expect(JSON.stringify(adapter.events)).not.toContain('fakeSubmitErrorMustNotLeak')
      expect(JSON.stringify(first)).not.toContain('fakeSubmitErrorMustNotLeak')
      // Resource cleanup is independent of the refused release and must not
      // erase the unresolved business outcome.
      expect(await adapter.terminate()).toEqual({ status: 'quiescent' })
      expect(await adapter.terminate()).toEqual({ status: 'quiescent' })
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBeGreaterThanOrEqual(1)
      await adapter.waitForQuiescence()
      expect(await adapter.waitForSettled()).toBe('quiescent')
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(await adapter.submit(command)).toEqual(first)
      expectRejected(await adapter.submit(submitCommand(adapter, 'new work after cleanup')), 'unresolved-outcome')
      expectRejected(await adapter.release(releaseCommand(adapter)), 'unresolved-outcome')
      expect(session.prompts).toEqual([command.prompt])
    }
    {
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      })
      const command = submitCommand(adapter, 'Concurrent duplicate submit must be one send.')
      const first = adapter.submit(command)
      const duplicate = adapter.submit(command)
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit')
      releaseSubmit!()
      const [left, right] = await Promise.all([first, duplicate])
      expect(left).toEqual(right)
      expectAccepted(left)
      expect(session.prompts).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(1)
      session.push(claudeResultSuccess('result-concurrent', 'One accepted turn.'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed' })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
  })

  it('resumes only the exact session/directory/policy and rejects mismatched init without session-ready', async () => {
    const first = await start({}, { generation: 1 })
    const original = first.adapter.sessionRef
    expect(original).not.toBeNull()
    first.session.finish('exited')
    await first.adapter.waitForQuiescence()
    const ref: ClaudeSessionRef = original!

    // A resumed CLI may report a per-turn cwd changed by a foreground `cd`.
    // Restore checks the persisted Claude session id, not that metadata.
    const resumedTransport = new FakeClaudeTransport({ init: { cwd: 'C:\\fixture\\elsewhere' } })
    const resumed = await ClaudeSessionAdapter.start({
      transport: resumedTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 2, resume: ref,
      writeAuthority: new FixtureWriteAuthority(2),
    })
    expect(resumedTransport.launches[0]?.mode).toEqual({ kind: 'resume', ref })
    expect(resumed.events[0]).toEqual({
      kind: 'session-ready', generation: 2, resumed: true, session: ref,
    })
    expect(resumed.sessionRef).toEqual(ref)
    expect(resumed.reportedWorkingDirectory).toBe('C:\\fixture\\elsewhere')
    resumedTransport.sessions[0]!.push(claudeInit(ref.sessionId, 'C:\\fixture\\even-further'))
    await ticks()
    expect(resumed.phase).toBe('ready')
    expect(resumed.reportedWorkingDirectory).toBe('C:\\fixture\\even-further')
    // Launch cwd remains the immutable binding/permission root.
    expect(resumed.sessionRef).toEqual(ref)
    expect(ofKind(resumed.events, 'session-ready')).toHaveLength(1)
    resumedTransport.sessions[0]!.finish('exited')
    await resumed.waitForQuiescence()

    const freshTransport = new FakeClaudeTransport()
    const fresh = await ClaudeSessionAdapter.start({
      transport: freshTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 3,
      writeAuthority: new FixtureWriteAuthority(3),
    })
    expect(freshTransport.launches[0]?.mode).toEqual({ kind: 'fresh' })
    expect(fresh.events[0]).toMatchObject({ kind: 'session-ready', generation: 3, resumed: false })
    freshTransport.sessions[0]!.finish('exited')
    await fresh.waitForQuiescence()

    const wrongDirectoryTransport = new FakeClaudeTransport()
    await expect(ClaudeSessionAdapter.start({
      transport: wrongDirectoryTransport, workingDirectory: 'C:\\fixture\\other', permissionPolicy: disabled,
      generation: 4, resume: ref, writeAuthority: new FixtureWriteAuthority(4),
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongDirectoryTransport.launches).toHaveLength(0)

    const wrongPolicyTransport = new FakeClaudeTransport()
    await expect(ClaudeSessionAdapter.start({
      transport: wrongPolicyTransport, workingDirectory: CWD, permissionPolicy: allowRead, generation: 4, resume: ref,
      writeAuthority: new FixtureWriteAuthority(4),
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongPolicyTransport.launches).toHaveLength(0)

    const wrongIdentityTransport = new FakeClaudeTransport({ init: { sessionId: 'other-sdk-session' } })
    await expect(ClaudeSessionAdapter.start({
      transport: wrongIdentityTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 4, resume: ref,
      writeAuthority: new FixtureWriteAuthority(4),
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongIdentityTransport.launches).toHaveLength(1)
    expect(wrongIdentityTransport.sessions[0]?.closeCalls).toBeGreaterThanOrEqual(1)
    expect(wrongIdentityTransport.launches[0]?.mode.kind).toBe('resume')

    const wrongCwdTransport = new FakeClaudeTransport({ init: { cwd: 'C:\\fixture\\wrong-cwd' } })
    await expect(ClaudeSessionAdapter.start({
      transport: wrongCwdTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 1,
      writeAuthority: new FixtureWriteAuthority(1),
    })).rejects.toMatchObject({ code: 'init-mismatch' })
    expect(wrongCwdTransport.sessions[0]?.closeCalls).toBeGreaterThanOrEqual(1)
  })

  it('redacts configured secrets and credential-shaped text across split adapter deltas', async () => {
    const secret = 'fixture-adapter-secret-9f8e7d6c'
    const { adapter, session } = await start({}, { redactSecrets: [secret] })
    expectAccepted(await adapter.submit(submitCommand(adapter, 'Stream credential-shaped fixture text.')))
    const raw = 'x'.repeat(40) + 'Bearer fakeAdapterBearerToken123 ' + secret + ' sk-ant-ADAPTERNOTREALKEY0123456789'
    const chunks = [
      'x'.repeat(40) + 'Bear',
      'er fakeAdapterBearerToken123 ' + secret.slice(0, 10),
      secret.slice(10) + ' sk-ant-',
      'ADAPTERNOTREALKEY0123456789',
    ]
    session.push(claudeStreamMessageStart('redaction-message-start'))
    for (const [index, chunk] of chunks.entries()) session.push(claudeTextDelta(`partial-${index}`, chunk))
    session.push(claudeStreamMessageStop('redaction-message-stop'))
    session.push(claudeResultSuccess('result', raw))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
    expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed' })
    expect(deltaText(adapter.events)).toBe(new ClaudeRedactor([secret]).redact(raw))
    const serialized = JSON.stringify(adapter.events)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('fakeAdapterBearerToken123')
    expect(serialized).not.toContain('ADAPTERNOTREALKEY0123456789')
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('fails closed for new permission callbacks and late approval decisions after accepted cancel', async() => {
    const { timers, scheduled } = manualTimers()
    const { adapter, session } = await start({}, { permissionPolicy: allowRead, timers })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Request one read, then cancel.')))
    const pending = session.requestPermission('fixture.read', 'tool-before-cancel')
    await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1, 'pre-cancel approval')
    const originalApproval = ofKind(adapter.events, 'approval-requested')[0]!
    const cancel = cancelCommand(adapter)
    expectAccepted(await adapter.cancel(cancel))
    expect(await pending).toMatchObject({ behavior: 'deny' })
    await eventually(() => session.interruptCalls === 1 && scheduled.length === 1, 'interrupt and grace')

    // New callback arriving while interrupt has not taken effect is denied
    // immediately and leaves no pending approval or tool-started event.
    expect(await session.requestPermission('fixture.read', 'tool-late-after-cancel')).toMatchObject({ behavior: 'deny' })
    expect(await session.requestPermission('fixture.read', 'tool-before-cancel')).toMatchObject({ behavior: 'deny' })
    await ticks()
    expect(ofKind(adapter.events, 'approval-requested')).toHaveLength(1)
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    expect(ofKind(adapter.events, 'tool-completed')).toEqual([{
      kind: 'tool-completed', generation: 1, turnId: submitted.turnId,
      toolUseId: 'tool-before-cancel', outcome: 'cancelled',
    }])

    expectRejected(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, originalApproval.approvalId, 'approve')),
      'approval-already-resolved')
    expectRejected(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, 'approval-fabricated', 'approve')),
      'approval-already-resolved')
    expectRejected(await adapter.submit(submitCommand(adapter, 'new work while cancellation pending')), 'cancellation-pending')
    await ticks()
    expect(ofKind(adapter.events, 'approval-resolved')).toHaveLength(1)
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    expect(session.interruptCalls).toBe(1)
    expect(session.terminateCalls).toBe(0)
    expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')

    session.finish('exited')
    await adapter.waitForQuiescence()
    expect(scheduled).toHaveLength(1)
    expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
      kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'cancelled',
    }])
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    expect(session.terminateCalls).toBe(0)
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('escalates cancellation to forced termination after interrupt rejection or grace expiry', async() => {
    {
      const { adapter, session } = await start({
        onInterrupt: async () => { throw new Error('fake interrupt failed') },
      }, { permissionPolicy: allowRead })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Interrupt will fail.')))
      const pending = session.requestPermission('fixture.read', 'tool-cancel-interrupt-failure')
      await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
      expectAccepted(await adapter.cancel(cancelCommand(adapter)))
      expect(await pending).toMatchObject({ behavior: 'deny' })
      await adapter.waitForQuiescence()
      expect(session.interruptCalls).toBe(1)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBeGreaterThanOrEqual(1)
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'cancelled',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
    {
      const { timers, scheduled } = manualTimers()
      const { adapter, session } = await start({}, { timers })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Interrupt succeeds but nothing happens.')))
      const cancel = cancelCommand(adapter)
      expectAccepted(await adapter.cancel(cancel))
      await eventually(() => session.interruptCalls === 1 && scheduled.length === 1, 'bounded cancellation grace')
      await ticks()
      expect(session.terminateCalls).toBe(0)
      expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')

      scheduled[0]!()
      await adapter.waitForQuiescence()
      expect(session.interruptCalls).toBe(1)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBeGreaterThanOrEqual(1)
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'cancelled',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
    {
      const { timers, scheduled } = manualTimers()
      const { adapter, session } = await start({}, { timers })
      expectAccepted(await adapter.submit(submitCommand(adapter, 'Cancelled turn ends but process must still exit.')))
      expectAccepted(await adapter.cancel(cancelCommand(adapter)))
      await eventually(() => session.interruptCalls === 1 && scheduled.length === 1)
      session.push(claudeResultError('result-cancelled'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'cancelled' })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
      // A grace callback that fires after finalization is inert.
      scheduled[0]!()
      await ticks()
      expect(session.terminateCalls).toBe(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
    {
      const { adapter, session } = await start({
        onInterrupt: async () => { throw new Error('fake interrupt failed') },
        onTerminate: async session => { session.resolveExit('unknown'); session.endStream() },
        onClose: async session => { session.endStream() },
      })
      expectAccepted(await adapter.submit(submitCommand(adapter, 'Forced termination still cannot prove exit.')))
      expectAccepted(await adapter.cancel(cancelCommand(adapter)))
      const waiting = adapter.waitForQuiescence()
      const waitingResult = expect(waiting).rejects.toMatchObject({
        name: 'ClaudeAdapterError', code: 'quiescence-unknown',
      })
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await waitingResult
      expect(session.interruptCalls).toBe(1)
      expect(session.terminateCalls).toBe(1)
      expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'outcome-unknown' })
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    }
  })

  it('refuses release while submit is in flight and never accepts a late delivery after cleanup began', async () => {
    {
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      })
      const pending = adapter.submit(submitCommand(adapter, 'In-flight delivery blocks release.'))
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit')
      expectRejected(await adapter.release(releaseCommand(adapter)), 'not-quiescent')
      expect(session.closeCalls).toBe(0)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      releaseSubmit!()
      const accepted = expectAccepted(await pending)
      expect(session.closeCalls).toBe(0)
      session.push(claudeResultSuccess('result-after-submit', 'Completed after release was refused.'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({
        outcome: 'completed', turnId: accepted.turnId,
      })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
    {
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      })
      const command = submitCommand(adapter, 'Delivery completes only after cleanup began.')
      const pending = adapter.submit(command)
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit')
      expect(await adapter.terminate()).toEqual({ status: 'quiescent' })
      releaseSubmit!()
      const late = await pending
      expect(late).toEqual({
        commandId: command.commandId, generation: 1, status: 'outcome-unknown', reason: 'completion-unknown',
      })
      expect(await adapter.submit(command)).toEqual(late)
      expect(session.prompts).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expectRejected(await adapter.submit(submitCommand(adapter, 'no new turn after late delivery')), 'unresolved-outcome')
    }
    {
      let finishClose: (() => void) | null = null
      const { adapter, session } = await start({
        onClose: async session => {
          await new Promise<void>(resolve => { finishClose = resolve })
          session.finish('exited')
        },
      })
      const release = adapter.release(releaseCommand(adapter))
      await eventually(() => finishClose !== null, 'release close in progress')
      expectRejected(await adapter.submit(submitCommand(adapter, 'submit during release')), 'release-pending')
      expect(session.prompts).toHaveLength(0)
      finishClose!()
      expectCompleted(await release)
      expect(session.closeCalls).toBe(1)
    }
  })

  it('requires explicit generation and write authority, and fences old adapters through shared authority', async() => {
    {
      const missingGeneration = new FakeClaudeTransport()
      await expect(ClaudeSessionAdapter.start({
        transport: missingGeneration, workingDirectory: CWD, permissionPolicy: disabled,
      } as unknown as ClaudeAdapterOptions)).rejects.toMatchObject({ code: 'launch-failed' })
      const missingAuthority = new FakeClaudeTransport()
      await expect(ClaudeSessionAdapter.start({
        transport: missingAuthority, workingDirectory: CWD, permissionPolicy: disabled, generation: 1,
      } as unknown as ClaudeAdapterOptions)).rejects.toMatchObject({ code: 'launch-failed' })
      expect(missingGeneration.launches).toHaveLength(0)
      expect(missingAuthority.launches).toHaveLength(0)
      const revoked = new FakeClaudeTransport()
      await expect(ClaudeSessionAdapter.start({
        transport: revoked, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 1, writeAuthority: new FixtureWriteAuthority(7),
      })).rejects.toMatchObject({ code: 'stale-generation' })
      expect(revoked.launches).toHaveLength(0)
    }
    {
      const authority = new FixtureWriteAuthority(1)
      const first = await start({}, { generation: 1, writeAuthority: authority, permissionPolicy: allowRead })
      const submitted = expectAccepted(await first.adapter.submit(submitCommand(first.adapter, 'Generation one prompt.')))
      const pending = first.session.requestPermission('fixture.read', 'gen1-pending-tool')
      await eventually(() => ofKind(first.adapter.events, 'approval-requested').length === 1, 'gen1 pending approval')
      const approval = ofKind(first.adapter.events, 'approval-requested')[0]!
      const ref = first.adapter.sessionRef!

      // Host advances the sole writer lease; the still-live old adapter must
      // no longer write to its transport or be allowed to approve a tool.
      authority.grant(2)
      const secondTransport = new FakeClaudeTransport()
      let secondId = 0
      const second = await ClaudeSessionAdapter.start({
        transport: secondTransport, workingDirectory: CWD, permissionPolicy: allowRead,
        generation: 2, writeAuthority: authority, resume: ref,
        idFactory: prefix => `gen2-${prefix}-${++secondId}`,
      })
      expect(second.events[0]).toMatchObject({ kind: 'session-ready', generation: 2, resumed: true })
      expect(second.sessionRef).toEqual(ref)
      const secondSession = secondTransport.sessions[0]!

      expectRejected(await first.adapter.submit(submitCommand(first.adapter, 'stale prompt')), 'stale-generation')
      expectRejected(await first.adapter.decideApproval(decideCommand(first.adapter, submitted.turnId!, approval.approvalId, 'approve')),
        'stale-generation')
      expectRejected(await first.adapter.cancel(cancelCommand(first.adapter)), 'stale-generation')
      expectRejected(await first.adapter.release(releaseCommand(first.adapter)), 'stale-generation')
      expect(await first.session.requestPermission('fixture.read', 'gen1-late-tool')).toMatchObject({ behavior: 'deny' })
      expect(await first.session.requestPermission('fixture.read', 'gen1-pending-tool')).toMatchObject({ behavior: 'deny' })
      await ticks()
      expect(first.session.prompts).toEqual(['Generation one prompt.'])
      expect(first.session.interruptCalls).toBe(0)
      expect(first.session.closeCalls).toBe(0)
      expect(ofKind(first.adapter.events, 'approval-requested')).toHaveLength(1)
      expect(ofKind(first.adapter.events, 'approval-resolved')).toHaveLength(0)
      expect(ofKind(first.adapter.events, 'tool-started')).toHaveLength(0)
      expect(secondTransport.sessions).toHaveLength(1)
      expect(secondSession.prompts).toEqual([])

      const accepted = expectAccepted(await second.submit(submitCommand(second, 'Generation two prompt.')))
      expect(secondSession.prompts).toEqual(['Generation two prompt.'])
      const secondPending = secondSession.requestPermission('fixture.read', 'gen2-tool')
      await eventually(() => ofKind(second.events, 'approval-requested').length === 1, 'gen2 approval')
      const secondApproval = ofKind(second.events, 'approval-requested')[0]!
      expectAccepted(await second.decideApproval(
        decideCommand(second, accepted.turnId!, secondApproval.approvalId, 'approve')))
      expect(await secondPending).toEqual({ behavior: 'allow' })
      secondSession.push(claudeToolResult('gen2-tool', false, 'fixture tool result must stay private'))
      secondSession.push(claudeResultSuccess('gen2-result', 'Generation two answer.'))
      await eventually(() => ofKind(second.events, 'turn-finished').length === 1, 'gen2 finish')
      expect(ofKind(second.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed' })
      expect(deltaText(second.events)).toBe('Generation two answer.')

      // Cleanup remains available to the revoked owner but grants no writes
      // and never erases the old unresolved business state.
      expect(await first.adapter.terminate()).toEqual({ status: 'quiescent' })
      expect(await pending).toMatchObject({ behavior: 'deny' })
      expect(first.session.terminateCalls).toBe(1)
      expect(first.session.closeCalls).toBeGreaterThanOrEqual(1)
      expectRejected(await first.adapter.submit(submitCommand(first.adapter, 'old adapter after cleanup')), 'stale-generation')
      expect(first.session.prompts).toEqual(['Generation one prompt.'])
      expectCompleted(await second.release(releaseCommand(second)))
    }
    {
      const authority = new FixtureWriteAuthority(1)
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      }, { writeAuthority: authority })
      const command = submitCommand(adapter, 'Revoked while delivery is in flight.')
      const pending = adapter.submit(command)
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit')
      authority.grant(2)
      releaseSubmit!()
      expect(await pending).toEqual({
        commandId: command.commandId, generation: 1, status: 'outcome-unknown', reason: 'completion-unknown',
      })
      expect(session.prompts).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(await adapter.terminate()).toEqual({ status: 'quiescent' })
      expect(session.terminateCalls).toBe(1)
      expectRejected(await adapter.submit(submitCommand(adapter, 'old adapter after cleanup')), 'stale-generation')
    }
    {
      const authority = new FixtureWriteAuthority(1)
      const { adapter, session } = await start({}, { writeAuthority: authority, permissionPolicy: allowRead })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Authority revoked with pending approval.')))
      const pending = session.requestPermission('fixture.read', 'revoked-pending-tool')
      await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1)
      const approval = ofKind(adapter.events, 'approval-requested')[0]!
      authority.grant(3)
      expectRejected(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, approval.approvalId, 'approve')),
        'stale-generation')
      await ticks()
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
      // No new callback may reuse the revoked adapter's pending approval.
      expect(await session.requestPermission('fixture.read', 'revoked-pending-tool')).toMatchObject({ behavior: 'deny' })
      expect(await adapter.terminate()).toEqual({ status: 'quiescent' })
      expect(await pending).toMatchObject({ behavior: 'deny' })
      expect(ofKind(adapter.events, 'tool-started')).toHaveLength(0)
    }
  })

  it('keeps launch cwd immutable across later per-turn init frames and disconnects on a changed sessionId', async() => {
    {
      const { adapter, session } = await start()
      expect(adapter.reportedWorkingDirectory).toBe(CWD)
      session.push(claudeInit('fake-sdk-session-1', 'C:\\fixture\\workspace\\after-cd'))
      await ticks()
      expect(adapter.phase).toBe('ready')
      expect(adapter.reportedWorkingDirectory).toBe('C:\\fixture\\workspace\\after-cd')
      expect(adapter.sessionRef).toEqual({
        sessionId: 'fake-sdk-session-1', workingDirectory: CWD, permissionPolicy: disabled,
      })
      expect(ofKind(adapter.events, 'session-ready')).toHaveLength(1)
      expect(session.closeCalls).toBe(0)
      expectAccepted(await adapter.submit(submitCommand(adapter, 'Work after a foreground cd.')))
      session.push(claudeResultSuccess('result-after-cd', 'Still the same session.'))
      await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'completed' })
      expectCompleted(await adapter.release(releaseCommand(adapter)))
    }
    {
      const { adapter, session } = await start()
      session.push(claudeInit('fake-sdk-session-1', 'C:\\fixture\\workspace\\after-cd'))
      await ticks()
      expect(adapter.phase).toBe('ready')
      session.push(claudeInit('other-sdk-session', 'C:\\fixture\\workspace\\after-cd'))
      await eventually(() => adapter.phase !== 'ready', 'changed session id disconnect')
      expect(session.closeCalls).toBeGreaterThanOrEqual(1)
      expect(ofKind(adapter.events, 'session-ready')).toHaveLength(1)
      expect(adapter.reportedWorkingDirectory).toBe('C:\\fixture\\workspace\\after-cd')
      expectRejected(await adapter.submit(submitCommand(adapter, 'must not write after identity change')), 'not-connected')
      expect(session.prompts).toHaveLength(0)
    }
  })

  it('streams pre-tool prose and final answer as separate assistant segments and completes the tool turn', async() => {
    const { adapter, session } = await start({}, { permissionPolicy: allowRead })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Read the fixture, then answer.')))
    const pre = 'Let me inspect the fixture first. '
    session.push(claudeStreamMessageStart('message-start-1'))
    session.push(claudeTextDelta('pre-tool-delta', pre))
    session.push(claudeStreamMessageStop('message-stop-1'))
    session.push(claudeAssistantText('assistant-pre-tool', pre))
    await eventually(() => deltaText(adapter.events) === pre, 'flushed pre-tool prose')
    expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)

    const pending = session.requestPermission('fixture.read', 'tool-multi-segment')
    await eventually(() => ofKind(adapter.events, 'approval-requested').length === 1, 'multi-segment approval')
    const approval = ofKind(adapter.events, 'approval-requested')[0]!
    expectAccepted(await adapter.decideApproval(decideCommand(adapter, submitted.turnId!, approval.approvalId, 'approve')))
    expect(await pending).toEqual({ behavior: 'allow' })
    session.push(claudeToolResult('tool-multi-segment', false, 'fakeToolResultContentMustNotLeak'))
    await eventually(() => ofKind(adapter.events, 'tool-completed').length === 1, 'multi-segment tool result')
    expect(ofKind(adapter.events, 'tool-completed')[0]).toMatchObject({ outcome: 'completed' })

    const final = 'The fixture was read successfully.'
    session.push(claudeStreamMessageStart('message-start-2'))
    session.push(claudeTextDelta('final-delta', final))
    session.push(claudeStreamMessageStop('message-stop-2'))
    session.push(claudeAssistantText('assistant-final', final))
    session.push(claudeResultSuccess('result-multi-segment', final))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1, 'multi-segment turn finish')
    expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
      kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'completed',
    }])
    // Both top-level assistant text segments are emitted, but result.result
    // was reconciled only against the final answer segment.
    expect(deltaText(adapter.events)).toBe(pre + final)
    expect(ofKind(adapter.events, 'tool-started')).toHaveLength(1)
    expect(JSON.stringify(adapter.events)).not.toContain('fakeToolResultContentMustNotLeak')
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('treats exit observation as terminal without waiting for the reader iterator to end', async() => {
    {
      const { adapter, session } = await start({
        onTerminate: () => new Promise<void>(() => { /* terminate request hangs */ }),
        onClose: () => new Promise<void>(() => { /* close request hangs */ }),
      })
      const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Unknown exit with iterator still open.')))
      // Explicit unknown exit with neither endStream() nor failStream(). The
      // unknown exit requests forced teardown once without closing the stream.
      session.resolveExit('unknown')
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await eventually(() => session.terminateCalls === 1 && session.closeCalls === 1, 'unknown exit forced cleanup')
      await expect(adapter.waitForQuiescence()).rejects.toMatchObject({ code: 'quiescence-unknown' })
      expect(adapter.phase).toBe('disconnected')
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'outcome-unknown',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      const before = adapter.events
      session.push(claudeTextDelta('late-after-unknown-exit', 'x'.repeat(40)))
      session.push(claudeInit('fake-sdk-session-1', 'C:\\fixture\\after-unknown-exit'))
      await ticks(8)
      expect(adapter.events).toEqual(before)
      expect(adapter.reportedWorkingDirectory).toBe(CWD)
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await expect(adapter.waitForQuiescence()).rejects.toMatchObject({ code: 'quiescence-unknown' })
      expect(await adapter.terminate()).toEqual({ status: 'cleanup-unknown' })
      await ticks(4)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
    }
    {
      const { adapter, session } = await start()
      // Confirmed exit also settles even if the iterator never closes.
      session.resolveExit('exited')
      await adapter.waitForQuiescence()
      expect(adapter.phase).toBe('exited')
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      const before = adapter.events
      session.push(claudeInit('fake-sdk-session-1', 'C:\\fixture\\after-confirmed-exit'))
      await ticks(8)
      expect(adapter.events).toEqual(before)
      expect(adapter.reportedWorkingDirectory).toBe(CWD)
      expect(await adapter.waitForSettled()).toBe('quiescent')
    }
  })

  it('schedules cancellation grace before awaiting interrupt so a never-settling interrupt still escalates', async() => {
    const { timers, scheduled } = manualTimers()
    const { adapter, session } = await start({
      onInterrupt: () => new Promise<void>(() => { /* never settles */ }),
    }, { timers })
    const submitted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Interrupt promise never settles.')))
    const commandId = cancelCommand(adapter)
    expectAccepted(await adapter.cancel(commandId))
    await eventually(() => session.interruptCalls === 1 && scheduled.length === 1, 'grace installed with interrupt')
    await ticks()
    expect(session.terminateCalls).toBe(0)
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
    scheduled[0]!()
    await adapter.waitForQuiescence()
    expect(session.interruptCalls).toBe(1)
    expect(session.terminateCalls).toBe(1)
    expect(session.closeCalls).toBeGreaterThanOrEqual(1)
    expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
      kind: 'turn-finished', generation: 1, turnId: submitted.turnId, outcome: 'cancelled',
    }])
    expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
  })

  it('does not let hanging or rejecting teardown calls block exit settlement and shares one forced termination', async() => {
    {
      const { adapter, session } = await start({
        onTerminate: () => new Promise<void>(() => { /* cleanup promise hangs forever */ }),
        onClose: () => new Promise<void>(() => { /* cleanup promise hangs forever */ }),
      })
      const accepted = expectAccepted(await adapter.submit(submitCommand(adapter, 'Terminate while teardown promises hang.')))
      const termination = adapter.terminate()
      const terminationAgain = adapter.terminate()
      await eventually(() => session.terminateCalls === 1 && session.closeCalls === 1, 'best-effort teardown requests')
      // Confirmed exit arrives independently of the hanging cleanup promises.
      session.resolveExit('exited')
      expect(await termination).toEqual({ status: 'quiescent' })
      expect(await terminationAgain).toEqual({ status: 'quiescent' })
      await adapter.waitForQuiescence()
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: accepted.turnId, outcome: 'outcome-unknown',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
    {
      const { adapter, session } = await start({
        onClose: () => new Promise<void>(() => { /* close hangs, exit arrives separately */ }),
      })
      const release = adapter.release(releaseCommand(adapter))
      await eventually(() => session.closeCalls === 1, 'release close requested')
      session.resolveExit('exited')
      expectCompleted(await release)
      expect(session.terminateCalls).toBe(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
    {
      const { adapter, session } = await start({
        onInterrupt: async () => { throw new Error('fake interrupt rejected') },
        onTerminate: async () => { throw new Error('fake terminate rejected') },
        onClose: async () => { throw new Error('fake close rejected') },
      })
      expectAccepted(await adapter.submit(submitCommand(adapter, 'All cleanup requests reject.')))
      expectAccepted(await adapter.cancel(cancelCommand(adapter)))
      await eventually(() => session.interruptCalls === 1 && session.terminateCalls === 1 && session.closeCalls === 1,
        'rejected cleanup escalation')
      expect(ofKind(adapter.events, 'turn-finished')).toHaveLength(0)
      const waiting = adapter.waitForQuiescence()
      const waitingResult = expect(waiting).rejects.toMatchObject({ code: 'quiescence-unknown' })
      session.resolveExit('unknown')
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await waitingResult
      expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({ outcome: 'outcome-unknown' })
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
    }
    {
      const { timers, scheduled } = manualTimers()
      let finishTerminate: (() => void) | null = null
      const { adapter, session } = await start({
        onInterrupt: () => new Promise<void>(() => { /* never settles */ }),
        onTerminate: async session => {
          await new Promise<void>(resolve => { finishTerminate = resolve })
          session.finish('exited')
        },
        onClose: async () => { /* close returns without proving exit */ },
      }, { timers })
      const accepted = expectAccepted(await adapter.submit(
        submitCommand(adapter, 'Escalation and explicit termination share one request.')))
      const cancel = cancelCommand(adapter)
      expectAccepted(await adapter.cancel(cancel))
      await eventually(() => scheduled.length === 1 && session.interruptCalls === 1, 'interrupt pending with grace')
      scheduled[0]!()
      const termination = adapter.terminate()
      const terminationAgain = adapter.terminate()
      await eventually(() => session.terminateCalls === 1 && finishTerminate !== null, 'single escalated termination')
      expect(session.closeCalls).toBe(1)
      finishTerminate!()
      expect(await termination).toEqual({ status: 'quiescent' })
      expect(await terminationAgain).toEqual({ status: 'quiescent' })
      expect(session.interruptCalls).toBe(1)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(ofKind(adapter.events, 'turn-finished')).toEqual([{
        kind: 'turn-finished', generation: 1, turnId: accepted.turnId, outcome: 'cancelled',
      }])
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
  })

  it('propagates an unexpected work failure to concurrent same-ID callers without sending a prompt', async() => {
    let failTurnId = true
    let attempts = 0
    const { adapter, session } = await start({}, {
      idFactory: prefix => {
        if (prefix === 'turn') {
          attempts += 1
          if (failTurnId) throw new Error('fake id factory failure')
          return `turn-recovered-${attempts}`
        }
        return `${prefix}-fixture`
      },
    })
    const command = submitCommand(adapter, 'No prompt may be sent if the turn id cannot be allocated.')
    const first = adapter.submit(command)
    const second = adapter.submit(command)
    const firstRejected = expect(first).rejects.toThrow('fake id factory failure')
    const secondRejected = expect(second).rejects.toThrow('fake id factory failure')
    await firstRejected
    await secondRejected
    expect(attempts).toBe(1)
    expect(session.prompts).toHaveLength(0)
    expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)

    failTurnId = false
    const accepted = expectAccepted(await adapter.submit(command))
    expect(session.prompts).toEqual([command.prompt])
    expect(ofKind(adapter.events, 'turn-started')).toHaveLength(1)
    session.push(claudeResultSuccess('result-after-id-recovery', 'Recovered with one send.'))
    await eventually(() => ofKind(adapter.events, 'turn-finished').length === 1)
    expect(ofKind(adapter.events, 'turn-finished')[0]).toMatchObject({
      outcome: 'completed', turnId: accepted.turnId,
    })
    expectCompleted(await adapter.release(releaseCommand(adapter)))
  })

  it('settles an in-flight submit as outcome-unknown before exit may emit quiescent', async() => {
    {
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      })
      const command = submitCommand(adapter, 'Send promise never resolves before confirmed exit.')
      const pending = adapter.submit(command)
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit before exit')
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      session.resolveExit('exited')
      const receipt = await pending
      expect(receipt).toEqual({
        commandId: command.commandId, generation: 1, status: 'outcome-unknown', reason: 'completion-unknown',
      })
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      await adapter.waitForQuiescence()
      expect(await adapter.waitForSettled()).toBe('quiescent')
      expect(adapter.phase).toBe('exited')
      // The transport send promise is still pending; its late resolution must
      // not publish a turn, a second receipt or another quiet event.
      expect(session.prompts).toHaveLength(1)
      releaseSubmit!()
      await ticks(6)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(await adapter.submit(command)).toEqual(receipt)
      expect(session.prompts).toHaveLength(1)
      expectRejected(await adapter.submit(submitCommand(adapter, 'new work after terminal submit')), 'unresolved-outcome')
    }
    {
      let releaseSubmit: (() => void) | null = null
      const { adapter, session } = await start({
        onSubmit: async () => { await new Promise<void>(resolve => { releaseSubmit = resolve }) },
      })
      const command = submitCommand(adapter, 'Send promise never resolves before unknown exit.')
      const pending = adapter.submit(command)
      await eventually(() => session.prompts.length === 1 && releaseSubmit !== null, 'in-flight submit before unknown exit')
      const waiting = adapter.waitForQuiescence()
      const waitingResult = expect(waiting).rejects.toMatchObject({ code: 'quiescence-unknown' })
      session.resolveExit('unknown')
      const receipt = await pending
      expect(receipt).toEqual({
        commandId: command.commandId, generation: 1, status: 'outcome-unknown', reason: 'completion-unknown',
      })
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await waitingResult
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expect(session.prompts).toHaveLength(1)
      releaseSubmit!()
      await ticks(6)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
      expect(await adapter.submit(command)).toEqual(receipt)
      expect(session.prompts).toHaveLength(1)
      await expect(adapter.waitForQuiescence()).rejects.toMatchObject({ code: 'quiescence-unknown' })
    }
  })

  it('force-terminates its owned process on every pre-ready initialization failure and later identity breach', async() => {
    {
      const transport = new FakeClaudeTransport({
        init: { cwd: 'C:\\fixture\\wrong-init-cwd' },
        onClose: () => new Promise<void>(() => { /* close hangs after init mismatch */ }),
        onTerminate: async session => { session.finish('exited') },
      })
      await expect(ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 1, writeAuthority: new FixtureWriteAuthority(1),
      })).rejects.toMatchObject({ code: 'init-mismatch' })
      const session = transport.sessions[0]!
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(transport.launches).toHaveLength(1)
    }
    {
      const ref: ClaudeSessionRef = {
        sessionId: 'fixture-persisted-session', workingDirectory: CWD, permissionPolicy: disabled,
      }
      const transport = new FakeClaudeTransport({
        init: { sessionId: 'different-session-id' },
        onClose: async () => { throw new Error('fake init close rejected') },
        onTerminate: async session => { session.resolveExit('unknown') },
      })
      await expect(ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 2, writeAuthority: new FixtureWriteAuthority(2), resume: ref,
      })).rejects.toMatchObject({ code: 'resume-mismatch' })
      const session = transport.sessions[0]!
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(transport.launches).toHaveLength(1)
    }
    {
      const authority = new FixtureWriteAuthority(1)
      const transport = new FakeClaudeTransport({
        autoInit: false,
        onClose: () => new Promise<void>(() => { /* close hangs after authority loss */ }),
        onTerminate: async session => { session.finish('exited') },
      })
      const starting = ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled, generation: 1, writeAuthority: authority,
      })
      await eventually(() => transport.sessions.length === 1, 'launched session awaits init')
      const session = transport.sessions[0]!
      authority.grant(2)
      session.push(claudeInit('fake-sdk-session-1', CWD))
      await expect(starting).rejects.toMatchObject({ code: 'stale-generation' })
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
    }
    {
      const transport = new FakeClaudeTransport({
        autoInit: false,
        onClose: () => new Promise<void>(() => { /* close hangs after early reader end */ }),
        onTerminate: async session => { session.finish('exited') },
      })
      const starting = ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 1, writeAuthority: new FixtureWriteAuthority(1),
      })
      await eventually(() => transport.sessions.length === 1, 'launched session awaits init')
      const session = transport.sessions[0]!
      session.endStream()
      await expect(starting).rejects.toMatchObject({ code: 'launch-failed' })
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
    }
    {
      const transport = new FakeClaudeTransport({
        onClose: () => new Promise<void>(() => { /* close hangs after identity breach */ }),
        onTerminate: async session => { session.finish('exited') },
      })
      const adapter = await ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 1, writeAuthority: new FixtureWriteAuthority(1),
      })
      const session = transport.sessions[0]!
      session.push(claudeInit('fake-sdk-session-1', 'C:\\fixture\\workspace\\changed-cwd'))
      await ticks()
      expect(adapter.phase).toBe('ready')
      session.push(claudeInit('different-session-after-ready', 'C:\\fixture\\workspace\\changed-cwd'))
      await adapter.waitForQuiescence()
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(ofKind(adapter.events, 'session-ready')).toHaveLength(1)
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
    }
  })

  it('requests one forced teardown when exit is unknown before ready or after ready', async() => {
    {
      const transport = new FakeClaudeTransport({
        autoInit: false,
        onTerminate: () => new Promise<void>(() => { /* terminate request hangs */ }),
        onClose: () => new Promise<void>(() => { /* close request hangs */ }),
      })
      const starting = ClaudeSessionAdapter.start({
        transport, workingDirectory: CWD, permissionPolicy: disabled,
        generation: 1, writeAuthority: new FixtureWriteAuthority(1),
      })
      await eventually(() => transport.sessions.length === 1, 'launched session awaits init')
      const session = transport.sessions[0]!
      // Explicit unknown exit with the iterator still open and no session-ready.
      session.resolveExit('unknown')
      await expect(starting).rejects.toMatchObject({ code: 'launch-failed' })
      await eventually(() => session.terminateCalls === 1 && session.closeCalls === 1, 'pre-ready unknown exit teardown')
      await ticks(6)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
      expect(transport.launches).toHaveLength(1)
    }
    {
      const { adapter, session } = await start({
        onTerminate: () => new Promise<void>(() => { /* terminate request hangs */ }),
        onClose: () => new Promise<void>(() => { /* close request hangs */ }),
      })
      expectAccepted(await adapter.submit(submitCommand(adapter, 'Unknown exit must force teardown once.')))
      const waiting = adapter.waitForQuiescence()
      const waitingResult = expect(waiting).rejects.toMatchObject({ code: 'quiescence-unknown' })
      session.resolveExit('unknown')
      expect(await adapter.waitForSettled()).toBe('cleanup-unknown')
      await waitingResult
      await eventually(() => session.terminateCalls === 1 && session.closeCalls === 1, 'ready unknown exit teardown')
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(0)
      // Cleanup was already requested when unknown exit was observed; the
      // public call must not send a second terminate/close request.
      expect(await adapter.terminate()).toEqual({ status: 'cleanup-unknown' })
      await ticks(6)
      expect(session.terminateCalls).toBe(1)
      expect(session.closeCalls).toBe(1)
    }
  })

  it('rejects start promptly after initialization failure even if terminate, close and exit never settle', async() => {
    const transport = new FakeClaudeTransport({
      init: { cwd: 'C:\\fixture\\wrong-never-settling-init' },
      onTerminate: () => new Promise<void>(() => { /* terminate request hangs */ }),
      onClose: () => new Promise<void>(() => { /* close request hangs */ }),
    })
    const rejected = ClaudeSessionAdapter.start({
      transport, workingDirectory: CWD, permissionPolicy: disabled,
      generation: 1, writeAuthority: new FixtureWriteAuthority(1),
    }).then(() => null, error => (error as ClaudeAdapterError).code)
    const outcome = await Promise.race([rejected, ticks(30).then(() => 'still-pending' as const)])
    expect(outcome).toBe('init-mismatch')
    const session = transport.sessions[0]!
    await eventually(() => session.terminateCalls === 1 && session.closeCalls === 1, 'init failure teardown requested')
    await ticks(10)
    expect(session.terminateCalls).toBe(1)
    expect(session.closeCalls).toBe(1)
    expect(transport.launches).toHaveLength(1)
  })
})
