import { describe, expect, it } from 'vitest'
import type { RuntimePermissionPolicy } from '../src/contract.ts'
import {
  ClaudeAdapterError,
  ClaudeSessionAdapter,
  type ClaudeAdapterOptions,
} from '../src/claude/adapter.ts'
import type {
  ClaudeCommand,
  ClaudeCommandReceipt,
  ClaudeEvent,
  ClaudeSessionRef,
} from '../src/claude/port.ts'
import { ClaudeRedactor } from '../src/claude/mapper.ts'
import {
  FakeClaudeTransport,
  claudeAssistantText,
  claudeAssistantToolUse,
  claudeResultError,
  claudeResultSuccess,
  claudeTextDelta,
  claudeToolResult,
  type FakeClaudeBehavior,
  type FakeClaudeSession,
} from './claude-fake-transport.ts'

const CWD = 'C:\\fixture\\workspace'
const disabled: RuntimePermissionPolicy = { toolPolicy: 'disabled' }
const allowRead: RuntimePermissionPolicy = { toolPolicy: 'approval-required', allowedTools: ['fixture.read'] }
type ExtraOptions = Partial<Pick<ClaudeAdapterOptions,
  'generation' | 'resume' | 'redactSecrets' | 'idFactory' | 'permissionPolicy' | 'workingDirectory'>>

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
  const adapter = await ClaudeSessionAdapter.start({
    transport, workingDirectory: CWD, permissionPolicy: disabled,
    idFactory: prefix => `${prefix}-${++nextId}`,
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
    session.push(claudeTextDelta('partial-1', first))
    session.push(claudeTextDelta('partial-1', first))
    session.push(claudeAssistantText('assistant-1', final))
    session.push(claudeAssistantText('assistant-2', final))
    session.push(claudeTextDelta('partial-subagent', 'subagent text must be ignored', 'parent-tool'))
    session.push(claudeTextDelta('partial-2', second))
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
      session.finish('exited')
      await adapter.waitForQuiescence()
      expect(ofKind(adapter.events, 'quiescent')).toHaveLength(1)
      expect(ofKind(adapter.events, 'turn-started')).toHaveLength(0)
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

    const resumedTransport = new FakeClaudeTransport()
    const resumed = await ClaudeSessionAdapter.start({
      transport: resumedTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 2, resume: ref,
    })
    expect(resumedTransport.launches[0]?.mode).toEqual({ kind: 'resume', ref })
    expect(resumed.events[0]).toEqual({
      kind: 'session-ready', generation: 2, resumed: true, session: ref,
    })
    expect(resumed.sessionRef).toEqual(ref)
    resumedTransport.sessions[0]!.finish('exited')
    await resumed.waitForQuiescence()

    const freshTransport = new FakeClaudeTransport()
    const fresh = await ClaudeSessionAdapter.start({
      transport: freshTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 3,
    })
    expect(freshTransport.launches[0]?.mode).toEqual({ kind: 'fresh' })
    expect(fresh.events[0]).toMatchObject({ kind: 'session-ready', generation: 3, resumed: false })
    freshTransport.sessions[0]!.finish('exited')
    await fresh.waitForQuiescence()

    const wrongDirectoryTransport = new FakeClaudeTransport()
    await expect(ClaudeSessionAdapter.start({
      transport: wrongDirectoryTransport, workingDirectory: 'C:\\fixture\\other', permissionPolicy: disabled,
      generation: 4, resume: ref,
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongDirectoryTransport.launches).toHaveLength(0)

    const wrongPolicyTransport = new FakeClaudeTransport()
    await expect(ClaudeSessionAdapter.start({
      transport: wrongPolicyTransport, workingDirectory: CWD, permissionPolicy: allowRead, generation: 4, resume: ref,
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongPolicyTransport.launches).toHaveLength(0)

    const wrongIdentityTransport = new FakeClaudeTransport({ init: { sessionId: 'other-sdk-session' } })
    await expect(ClaudeSessionAdapter.start({
      transport: wrongIdentityTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 4, resume: ref,
    })).rejects.toMatchObject({ code: 'resume-mismatch' })
    expect(wrongIdentityTransport.launches).toHaveLength(1)
    expect(wrongIdentityTransport.sessions[0]?.closeCalls).toBeGreaterThanOrEqual(1)
    expect(wrongIdentityTransport.launches[0]?.mode.kind).toBe('resume')

    const wrongCwdTransport = new FakeClaudeTransport({ init: { cwd: 'C:\\fixture\\wrong-cwd' } })
    await expect(ClaudeSessionAdapter.start({
      transport: wrongCwdTransport, workingDirectory: CWD, permissionPolicy: disabled, generation: 1,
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
    for (const [index, chunk] of chunks.entries()) session.push(claudeTextDelta(`partial-${index}`, chunk))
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
})
