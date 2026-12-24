import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  CONFORMANCE_PROMPTS,
} from '../src/conformance.ts'
import {
  PROPOSAL_RUNTIME_PRESET_ID,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeApprovalDecisionCommand,
  type RuntimeCancelCommand,
  type RuntimeCommandReceipt,
  type RuntimeDoor,
  type RuntimeEvent,
  type RuntimeOpenRequest,
  type RuntimePermissionPolicy,
  type RuntimeReleaseCommand,
  type RuntimeResumeRequest,
  type RuntimeSubmitCommand,
} from '../src/contract.ts'
import { MemoryRuntimeFixture } from '../src/memory-fixture.ts'

const WORKING_DIRECTORY = 'C:\\fixture\\workspace'
const TOOL_NAME = 'fixture.read'
const disabled: RuntimePermissionPolicy = { toolPolicy: 'disabled' }
const approvalPolicy: RuntimePermissionPolicy = { toolPolicy: 'approval-required', allowedTools: [TOOL_NAME] }

function newFixture(): MemoryRuntimeFixture {
  return new MemoryRuntimeFixture({
    defaultText: 'Fixture completed the plain turn.',
    scenarios: {
      [CONFORMANCE_PROMPTS.cancel]: { kind: 'hold', partialText: 'Fixture work is held until cancelled.' },
      [CONFORMANCE_PROMPTS.approval]: {
        kind: 'approval', toolName: TOOL_NAME, summary: 'Read a fixture value.', holdTool: true,
      },
      'approve-and-complete': {
        kind: 'approval', toolName: TOOL_NAME, summary: 'Read a fixture value.', holdTool: false,
        approvedText: 'The approved fixture tool completed.',
      },
    },
  })
}

function openRequest(sessionId: string, policy: RuntimePermissionPolicy = disabled): RuntimeOpenRequest {
  return {
    protocolVersion: 1, kind: 'session.open', openId: `open-${randomUUID()}`,
    presetId: PROPOSAL_RUNTIME_PRESET_ID,
    sessionId, workingDirectory: WORKING_DIRECTORY, permissionPolicy: policy,
  }
}

function submit(door: RuntimeDoor, prompt: string): RuntimeSubmitCommand {
  return {
    protocolVersion: 1, kind: 'command.submit', commandId: `cmd-${randomUUID()}`,
    sessionId: door.binding.sessionId, generation: door.binding.generation, prompt,
  }
}

function cancel(door: RuntimeDoor): RuntimeCancelCommand {
  return {
    protocolVersion: 1, kind: 'command.cancel', commandId: `cmd-${randomUUID()}`,
    sessionId: door.binding.sessionId, generation: door.binding.generation,
  }
}

function release(door: RuntimeDoor): RuntimeReleaseCommand {
  return {
    protocolVersion: 1, kind: 'command.release', commandId: `cmd-${randomUUID()}`,
    sessionId: door.binding.sessionId, generation: door.binding.generation,
  }
}

function decide(
  door: RuntimeDoor, turnId: string, approvalId: string, decision: 'approve' | 'deny',
): RuntimeApprovalDecisionCommand {
  return {
    protocolVersion: 1, kind: 'command.approval-decide', commandId: `cmd-${randomUUID()}`,
    sessionId: door.binding.sessionId, generation: door.binding.generation, turnId, approvalId, decision,
  }
}

function expectAccepted(receipt: RuntimeCommandReceipt): Extract<RuntimeCommandReceipt, { status: 'accepted' }> {
  expect(receipt.status).toBe('accepted')
  if (receipt.status !== 'accepted') throw new Error('expected accepted receipt')
  return receipt
}

function expectCompleted(receipt: RuntimeCommandReceipt): Extract<RuntimeCommandReceipt, { status: 'completed' }> {
  expect(receipt.status).toBe('completed')
  if (receipt.status !== 'completed') throw new Error('expected completed receipt')
  return receipt
}

function expectRejected(
  receipt: RuntimeCommandReceipt, code: Extract<RuntimeCommandReceipt, { status: 'rejected' }>['code'],
): Extract<RuntimeCommandReceipt, { status: 'rejected' }> {
  expect(receipt.status).toBe('rejected')
  if (receipt.status !== 'rejected') throw new Error('expected rejected receipt')
  expect(receipt.code).toBe(code)
  return receipt
}

async function until(door: RuntimeDoor, afterCursor: number, kind: RuntimeEvent['kind']): Promise<RuntimeEvent[]> {
  const events: RuntimeEvent[] = []
  for await (const event of door.observe(afterCursor)) {
    events.push(event)
    if (event.kind === kind) break
  }
  expect(events.at(-1)?.kind).toBe(kind)
  return events
}

async function untilQuiescent(door: RuntimeDoor, afterCursor: number): Promise<RuntimeEvent[]> {
  return until(door, afterCursor, 'session.quiescent')
}

function ofKind<K extends RuntimeEvent['kind']>(events: readonly RuntimeEvent[], kind: K):
Extract<RuntimeEvent, { kind: K }>[] {
  return events.filter((event): event is Extract<RuntimeEvent, { kind: K }> => event.kind === kind)
}

describe('memory fixture approval and cancellation matrix (not a real CLI)', () => {
  it('approval: one matching approved decision starts and completes one fixture tool; duplicates have no new effect', async () => {
    const fx = newFixture()
    const door = await fx.open(openRequest('approve-and-complete', approvalPolicy))
    const submission = submit(door, 'approve-and-complete')
    const accepted = expectAccepted(await door.submit(submission))
    let events = await until(door, accepted.cursor, 'approval.requested')
    const request = ofKind(events, 'approval.requested')[0]!
    const turnId = accepted.turnId!
    expect(request.turnId).toBe(accepted.turnId)
    expect(request.toolName).toBe(TOOL_NAME)
    expect(ofKind(events, 'tool.started')).toHaveLength(0)
    expectRejected(await door.decideApproval(decide(door, turnId, 'approval-does-not-exist', 'approve')), 'approval-not-found')
    const wrongTurn = decide(door, `wrong-${turnId}`, request.approvalId, 'approve')
    const wrongTurnReceipt = expectRejected(await door.decideApproval(wrongTurn), 'approval-not-found')
    expect(wrongTurnReceipt.cursor).toBe(request.seq)
    const command = decide(door, turnId, request.approvalId, 'approve')
    const decision = expectAccepted(await door.decideApproval(command))
    const duplicate = expectAccepted(await door.decideApproval(command))
    expect(duplicate).toEqual(decision)
    events = await untilQuiescent(door, decision.cursor)
    expect(ofKind(events, 'approval.resolved')).toMatchObject([{
      approvalId: request.approvalId, decision: 'approved', decisionCommandId: command.commandId,
      turnId: accepted.turnId, generation: 1,
    }])
    expect(ofKind(events, 'tool.started')).toMatchObject([{ toolCallId: request.toolCallId, toolName: TOOL_NAME, generation: 1 }])
    expect(ofKind(events, 'tool.completed')).toMatchObject([{ toolCallId: request.toolCallId, outcome: 'completed' }])
    expect(ofKind(events, 'text.completed')[0]?.text).toBe('The approved fixture tool completed.')
    expect(ofKind(events, 'turn.finished')).toMatchObject([{ turnId: accepted.turnId, outcome: 'completed' }])
    expect(ofKind(events, 'session.quiescent')).toHaveLength(1)
    expect(new Set(events.map(event => event.seq)).size).toBe(events.length)
    const completedToolId = ofKind(events, 'tool.started')[0]!.toolCallId
    expect(ofKind(events, 'tool.completed')).toHaveLength(1)
    expect(ofKind(events, 'tool.completed')[0]?.toolCallId).toBe(completedToolId)
    const late = await door.decideApproval(decide(door, turnId, request.approvalId, 'deny'))
    expectRejected(late, 'approval-already-resolved')
  })

  it('cancel while awaiting approval never starts the tool and rejects late approval', async () => {
    const fx = newFixture()
    const door = await fx.open(openRequest('cancel-after-request', approvalPolicy))
    const submission = submit(door, CONFORMANCE_PROMPTS.approval)
    const accepted = expectAccepted(await door.submit(submission))
    const prefix = await until(door, accepted.cursor, 'approval.requested')
    const request = ofKind(prefix, 'approval.requested')[0]!
    const cancellation = cancel(door)
    const acknowledgment = expectAccepted(await door.cancel(cancellation))
    expect(acknowledgment.kind).toBe('command.cancel')
    expect(acknowledgment.cursor).toBe(request.seq)
    const events = await untilQuiescent(door, acknowledgment.cursor)
    expect(events[0]).toMatchObject({ kind: 'cancel.observed', cancelCommandId: cancellation.commandId, turnId: accepted.turnId })
    expect(ofKind(events, 'approval.resolved')).toMatchObject([{ decision: 'cancelled', approvalId: request.approvalId }])
    expect(ofKind(events, 'tool.started')).toHaveLength(0)
    expect(ofKind(events, 'tool.completed')).toMatchObject([{ outcome: 'cancelled', toolCallId: request.toolCallId }])
    expect(ofKind(events, 'text.completed')).toHaveLength(0)
    expect(ofKind(events, 'turn.finished')).toMatchObject([{ outcome: 'cancelled', turnId: accepted.turnId }])
    expect(ofKind(events, 'session.quiescent')).toHaveLength(1)
    const late = await door.decideApproval(decide(door, accepted.turnId!, request.approvalId, 'approve'))
    expectRejected(late, 'approval-already-resolved')
  })

  it('cancel during an approved running tool reports cancellation and never claims tool completion', async () => {
    const fx = newFixture()
    const door = await fx.open(openRequest('cancel-while-tool', approvalPolicy))
    const accepted = expectAccepted(await door.submit(submit(door, CONFORMANCE_PROMPTS.approval)))
    const request = ofKind(await until(door, accepted.cursor, 'approval.requested'), 'approval.requested')[0]!
    const approval = expectAccepted(await door.decideApproval(decide(door, accepted.turnId!, request.approvalId, 'approve')))
    const runningEvents = await until(door, approval.cursor, 'tool.started')
    const running = ofKind(runningEvents, 'tool.started')[0]!
    expect(running.toolCallId).toBe(request.toolCallId)
    expect(ofKind(runningEvents, 'tool.completed')).toHaveLength(0)
    const cancellation = cancel(door)
    const acknowledgment = expectAccepted(await door.cancel(cancellation))
    expect(acknowledgment.cursor).toBe(running.seq)
    const rest = await untilQuiescent(door, acknowledgment.cursor)
    expect(ofKind(rest, 'tool.completed')).toMatchObject([{ toolCallId: request.toolCallId, outcome: 'cancelled' }])
    expect(ofKind(rest, 'tool.completed')[0]?.outcome).not.toBe('completed')
    expect(ofKind(rest, 'turn.finished')).toMatchObject([{ outcome: 'cancelled', turnId: accepted.turnId }])
    expect(ofKind(rest, 'text.completed')).toHaveLength(0)
    expect(ofKind(rest, 'session.quiescent')).toHaveLength(1)
  })

  it('approval expiry ends the turn without tool execution and a later decision cannot revive it', async () => {
    const fx = newFixture()
    const sessionId = 'expiry-session'
    const door = await fx.open(openRequest(sessionId, approvalPolicy))
    const accepted = expectAccepted(await door.submit(submit(door, CONFORMANCE_PROMPTS.approval)))
    const request = ofKind(await until(door, accepted.cursor, 'approval.requested'), 'approval.requested')[0]!
    fx.expireApproval(sessionId, request.approvalId)
    const events = await untilQuiescent(door, request.seq)
    expect(ofKind(events, 'approval.resolved')).toMatchObject([{ decision: 'expired', approvalId: request.approvalId }])
    expect(ofKind(events, 'approval.resolved')).toHaveLength(1)
    expect(ofKind(events, 'tool.started')).toHaveLength(0)
    expect(ofKind(events, 'tool.completed')).toMatchObject([{ outcome: 'denied', toolCallId: request.toolCallId }])
    expect(ofKind(events, 'turn.finished')).toMatchObject([{ outcome: 'failed', turnId: accepted.turnId }])
    expect(ofKind(events, 'session.quiescent')).toHaveLength(1)
    expectRejected(await door.decideApproval(decide(door, accepted.turnId!, request.approvalId, 'approve')), 'approval-already-resolved')
    expectRejected(await door.cancel(cancel(door)), 'no-active-turn')
  })

  it('fails closed for disabled and allowlist-miss tools before a turn, pending approval or tool exists', async () => {
    const fx = newFixture()
    const blocked: Array<[string, RuntimePermissionPolicy]> = [
      ['disabled-policy-tool', disabled],
      ['unlisted-tool-policy', { toolPolicy: 'approval-required', allowedTools: ['fixture.write'] }],
    ]
    for (const [sessionId, policy] of blocked) {
      const door = await fx.open(openRequest(sessionId, policy))
      const command = submit(door, CONFORMANCE_PROMPTS.approval)
      const rejected = expectRejected(await door.submit(command), 'permission-denied')
      expect(rejected.cursor).toBe(0)
      expect(await door.submit(structuredClone(command))).toEqual(rejected)
      expectRejected(await door.submit(submit(door, CONFORMANCE_PROMPTS.approval)), 'permission-denied')
      expectRejected(await door.cancel(cancel(door)), 'no-active-turn')
      // A zero cursor proves no hidden turn, approval or tool event was appended.
      const completed = expectCompleted(await door.release(release(door)))
      expect(completed.cursor).toBe(0)
      expect(() => door.observe(1)).toThrowError(/头游标/)
    }
  })
})

describe('ownership, rejection idempotency and unknown outcomes', () => {
  it('replays a lost open reply with the original binding, never as fresh authority', async () => {
    const fx = newFixture()
    const request = openRequest('lost-open-reply')
    const original = await fx.open(request)
    const binding = original.binding
    const reordered = Object.fromEntries(Object.entries(request).reverse()) as unknown as RuntimeOpenRequest
    const retry = await fx.open(reordered)
    expect(retry.binding).toEqual(binding)
    expect(retry.binding.generation).toBe(1)
    expect(retry.binding.headCursor).toBe(0)
    const accepted = expectAccepted(await retry.submit(submit(retry, CONFORMANCE_PROMPTS.text)))
    expect(accepted.generation).toBe(1)
    await untilQuiescent(retry, accepted.cursor)
    await expect(fx.open({ ...request, sessionId: 'different-open-session' }))
      .rejects.toMatchObject({ code: 'open-id-reused' })
    await expect(fx.open({ ...request, permissionPolicy: approvalPolicy }))
      .rejects.toMatchObject({ code: 'open-id-reused' })
    await expect(fx.open(openRequest(request.sessionId))).rejects.toMatchObject({ code: 'session-exists' })
    expectCompleted(await retry.release(release(retry)))
    const retriedAfterRelease = await fx.open(request)
    expect(retriedAfterRelease.binding).toEqual(binding)
    expectRejected(await retriedAfterRelease.submit(submit(retriedAfterRelease, 'release old owner must stay fenced')), 'stale-generation')
    const resume: RuntimeResumeRequest = {
      protocolVersion: 1, kind: 'session.resume', presetId: PROPOSAL_RUNTIME_PRESET_ID,
      sessionId: binding.sessionId, workingDirectory: binding.workingDirectory,
      permissionPolicy: binding.permissionPolicy, resumeRef: binding.resumeRef,
      expectedGeneration: binding.generation,
    }
    const next = await fx.resume(resume)
    expect(next.binding.generation).toBe(2)
    const retriedAfterResume = await fx.open(request)
    expect(retriedAfterResume.binding).toEqual(binding)
    expectRejected(await retriedAfterResume.submit(submit(retriedAfterResume, 'superseded owner must stay fenced')), 'stale-generation')
    expectAccepted(await next.submit(submit(next, CONFORMANCE_PROMPTS.text)))
  })

  it('refuses release while active and keeps a rejected commandId rejected even after quiescence', async () => {
    const fx = newFixture()
    const door = await fx.open(openRequest('release-fence'))
    const accepted = expectAccepted(await door.submit(submit(door, CONFORMANCE_PROMPTS.cancel)))
    await until(door, accepted.cursor, 'turn.started')
    const command = release(door)
    const refused = expectRejected(await door.release(command), 'not-quiescent')
    expect(await door.release({ ...command })).toEqual(refused)
    const acknowledgment = expectAccepted(await door.cancel(cancel(door)))
    await untilQuiescent(door, acknowledgment.cursor)
    // Same commandId+payload must replay its original rejected receipt; use a new command to release.
    expect(await door.release(command)).toEqual(refused)
    const completed = expectCompleted(await door.release(release(door)))
    expect(completed.cursor).toBe(acknowledgment.cursor + 3)
    const next = submit(door, 'must not run after release')
    expectRejected(await door.submit(next), 'stale-generation')
    expect(await door.release(command)).toEqual(refused)
    expect(await door.cancel(cancel(door))).toMatchObject({ status: 'rejected', code: 'stale-generation' })
  })

  it('resume during an active turn emits outcome-unknown, fences the old door and does not auto-replay', async () => {
    const fx = newFixture()
    const original = await fx.open(openRequest('resume-crash-session'))
    const binding = original.binding
    const accepted = expectAccepted(await original.submit(submit(original, CONFORMANCE_PROMPTS.cancel)))
    await until(original, accepted.cursor, 'turn.started')
    const request: RuntimeResumeRequest = {
      protocolVersion: 1, kind: 'session.resume', presetId: PROPOSAL_RUNTIME_PRESET_ID,
      sessionId: binding.sessionId, workingDirectory: binding.workingDirectory,
      permissionPolicy: binding.permissionPolicy, resumeRef: binding.resumeRef,
      expectedGeneration: binding.generation,
    }
    const next = await fx.resume(request)
    expect(next.binding.generation).toBe(2)
    expect(next.binding.headCursor).toBeGreaterThan(binding.headCursor)
    const oldEvents = await untilQuiescent(original, binding.headCursor)
    expect(ofKind(oldEvents, 'turn.finished')).toMatchObject([{ outcome: 'outcome-unknown', turnId: accepted.turnId }])
    expect(ofKind(oldEvents, 'turn.finished')[0]?.generation).toBe(1)
    expect(ofKind(oldEvents, 'turn.started')).toHaveLength(1)
    expectRejected(await original.submit(submit(original, 'stale owner must not write')), 'stale-generation')
    // The new generation replays the old history without another turn.start.
    expect(oldEvents.at(-1)?.seq).toBe(next.binding.headCursor)
    const historyViaNewDoor = await untilQuiescent(next, 0)
    expect(historyViaNewDoor).toEqual(oldEvents)
    expect(ofKind(historyViaNewDoor, 'turn.started')).toHaveLength(1)
    const fresh = expectAccepted(await next.submit(submit(next, CONFORMANCE_PROMPTS.text)))
    expect(fresh.cursor).toBe(next.binding.headCursor)
    const newEvents = await untilQuiescent(next, fresh.cursor)
    expect(newEvents[0]).toMatchObject({ kind: 'turn.started', generation: 2 })
    expect(ofKind(newEvents, 'turn.finished')).toMatchObject([{ outcome: 'completed', generation: 2 }])
    expect(ofKind(newEvents, 'turn.started')).toHaveLength(1)
  })

  it('returns outcome-unknown for an ambiguous submit, never starts a turn and blocks fresh commands', async () => {
    const fx = newFixture()
    const door = await fx.open(openRequest('ambiguous-submit'))
    fx.armAmbiguousNextSubmit()
    const command = submit(door, CONFORMANCE_PROMPTS.text)
    const unknown = await door.submit(command)
    expect(unknown).toMatchObject({ status: 'outcome-unknown', reason: 'acceptance-unknown', commandId: command.commandId, cursor: 0 })
    expect('turnId' in unknown).toBe(false)
    expect(await door.submit(command)).toEqual(unknown)
    expectRejected(await door.submit(submit(door, 'new work is unsafe while admission is unknown')), 'unresolved-outcome')
    expectRejected(await door.cancel(cancel(door)), 'unresolved-outcome')
    expectRejected(await door.decideApproval(decide(door, 'turn-none', 'approval-none', 'approve')), 'unresolved-outcome')
    expectRejected(await door.release(release(door)), 'unresolved-outcome')
    // No event was published for the unknown admission.
    const iterator = door.observe(0)[Symbol.asyncIterator]()
    const pending = iterator.next()
    let settled = false
    void pending.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 15))
    expect(settled).toBe(false)
    await iterator.return?.()
  })

  it('binds commands to the door session and rejects the wrong kind, stale generation and bad cursor', async () => {
    const fx = newFixture()
    const first = await fx.open(openRequest('bound-session-a'))
    const second = await fx.open(openRequest('bound-session-b'))
    const crossSession = { ...submit(first, CONFORMANCE_PROMPTS.text), sessionId: second.binding.sessionId }
    await expect(first.submit(crossSession)).rejects.toMatchObject({ code: 'wrong-session' })
    await expect(first.cancel(submit(first, CONFORMANCE_PROMPTS.text) as unknown as RuntimeCancelCommand))
      .rejects.toMatchObject({ code: 'invalid-message' })
    await expect(first.submit({ ...submit(first, CONFORMANCE_PROMPTS.text), extra: true } as unknown as RuntimeSubmitCommand))
      .rejects.toMatchObject({ code: 'invalid-message' })
    expectRejected(await first.submit({ ...submit(first, CONFORMANCE_PROMPTS.text), generation: 2 }), 'stale-generation')
    expect(() => first.observe(-1)).toThrowError(/非负整数游标/)
    expect(() => first.observe(0.5)).toThrowError(/非负整数游标/)
    expect(() => first.observe(Number.MAX_SAFE_INTEGER + 1)).toThrowError(/非负整数游标/)
    expect(() => first.observe(1)).toThrowError(/头游标/)
    try {
      first.observe(1)
    } catch (error) {
      expect(error).toMatchObject({ code: 'cursor-after-head' })
    }
  })
})
