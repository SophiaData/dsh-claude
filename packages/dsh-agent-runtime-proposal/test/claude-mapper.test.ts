import { describe, expect, it } from 'vitest'
import type { RuntimePermissionPolicy } from '../src/contract.ts'
import type { ClaudeEvent } from '../src/claude/port.ts'
import {
  ClaudeMessageMapper,
  ClaudeRedactor,
  evaluateClaudeToolRequest,
  readClaudeSessionInit,
  readClaudeToolResults,
} from '../src/claude/mapper.ts'
import {
  claudeAssistantText,
  claudeInit,
  claudePlainUser,
  claudeResultError,
  claudeResultSuccess,
  claudeStreamMessageStart,
  claudeStreamMessageStop,
  claudeTextDelta,
  claudeToolResult,
} from './claude-fake-transport.ts'

const disabled: RuntimePermissionPolicy = { toolPolicy: 'disabled' }
const allowRead: RuntimePermissionPolicy = { toolPolicy: 'approval-required', allowedTools: ['fixture.read'] }

function deltaText(events: readonly ClaudeEvent[]): string {
  let text = ''
  for (const event of events) if (event.kind === 'text-delta') text += event.delta
  return text
}

describe('pure Claude mapper and policy gate', () => {
  it('reads only system/init as session identity and result metadata without tool payloads', () => {
    expect(readClaudeSessionInit(claudeInit('sdk-session-1', '/fixture/workspace'))).toEqual({
      sessionId: 'sdk-session-1', cwd: '/fixture/workspace',
    })
    expect(readClaudeSessionInit(claudeTextDelta('p1', 'not init'))).toBeNull()
    expect(readClaudeSessionInit(claudeInit('', '/fixture/workspace'))).toBeNull()
    const observed = readClaudeToolResults(claudeToolResult('tool-1', true, 'fake content with secret token'))
    expect(observed).toEqual([{ toolUseId: 'tool-1', isError: true }])
    expect(JSON.stringify(observed)).not.toContain('fake content')
    expect(readClaudeToolResults(claudePlainUser('ordinary user text'))).toEqual([])
  })

  it('fails closed on disabled and unlisted tools; a listed tool still requires approval', () => {
    expect(evaluateClaudeToolRequest(disabled, 'fixture.read')).toEqual({ allowed: false, reason: 'tools-disabled' })
    expect(evaluateClaudeToolRequest(allowRead, 'fixture.write')).toEqual({ allowed: false, reason: 'tool-not-allowlisted' })
    expect(evaluateClaudeToolRequest(allowRead, 'fixture.read')).toEqual({ allowed: true, reason: 'approval-required-listed' })
  })

  it('streams deltas once, ignores duplicate/assistant text and never claims completed on divergence', () => {
    const mapper = new ClaudeMessageMapper(3, 'turn-1')
    const first = 'A'.repeat(40)
    const second = 'B'.repeat(20)
    const final = first + second
    const events: ClaudeEvent[] = []
    events.push(...mapper.map(claudeStreamMessageStart('message-start')))
    events.push(...mapper.map(claudeTextDelta('partial-1', first)))
    expect(deltaText(events)).toBe('A'.repeat(8))
    expect(deltaText(events).length).toBeGreaterThan(0)
    expect(mapper.map(claudeTextDelta('partial-1', first))).toEqual([])
    expect(mapper.map(claudeAssistantText('assistant-1', final))).toEqual([])
    expect(mapper.map(claudeAssistantText('assistant-2', final))).toEqual([])
    expect(mapper.map(claudeTextDelta('subagent-partial', 'must not leak into main text', 'parent-tool'))).toEqual([])
    events.push(...mapper.map(claudeTextDelta('partial-2', second)))
    events.push(...mapper.map(claudeStreamMessageStop('message-stop')))
    events.push(...mapper.map(claudeResultSuccess('result-1', final)))
    expect(deltaText(events)).toBe(final)
    const finished = events.filter(event => event.kind === 'turn-finished')
    expect(finished).toEqual([{ kind: 'turn-finished', generation: 3, turnId: 'turn-1', outcome: 'completed' }])
    expect(mapper.finished).toBe(true)
    expect(mapper.map(claudeResultSuccess('result-duplicate', final))).toEqual([])
    expect(mapper.map(claudeTextDelta('partial-late', 'late late late late late late late late late late'))).toEqual([])

    const fallback = new ClaudeMessageMapper(1, 'turn-final')
    expect(fallback.map(claudeAssistantText('assistant', 'Final repeated'))).toEqual([])
    const onlyFinal = fallback.map(claudeResultSuccess('result', 'Final repeated'))
    expect(deltaText(onlyFinal)).toBe('Final repeated')
    expect(onlyFinal.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'completed' })
    expect(onlyFinal.filter(event => event.kind === 'text-delta')).toHaveLength(1)

    const divergent = new ClaudeMessageMapper(1, 'turn-divergent')
    const partial: ClaudeEvent[] = [
      ...divergent.map(claudeStreamMessageStart('divergent-start')),
      ...divergent.map(claudeTextDelta('partial', 'A'.repeat(40))),
      ...divergent.map(claudeStreamMessageStop('divergent-stop')),
    ]
    const mismatch = divergent.map(claudeResultSuccess('result', 'B'.repeat(40)))
    expect(deltaText([...partial, ...mismatch])).toBe('A'.repeat(40))
    expect(mismatch.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'outcome-unknown' })
    expect(mismatch.some(event => event.kind === 'turn-finished' && event.outcome === 'completed')).toBe(false)
  })

  it('maps error results to failed finish and never emits their raw error strings', () => {
    const mapper = new ClaudeMessageMapper(1, 'turn-error')
    const fakeKey = 'sk-ant-NOTAREALKEY0123456789'
    const partial = 'partial safe output before failure '.repeat(3)
    const before: ClaudeEvent[] = [
      ...mapper.map(claudeStreamMessageStart('error-start')),
      ...mapper.map(claudeTextDelta('partial', partial)),
      ...mapper.map(claudeStreamMessageStop('error-stop')),
    ]
    const failed = mapper.map(claudeResultError('result-error', [`Bearer fakeBearerValue ${fakeKey}`]))
    expect(deltaText([...before, ...failed])).toBe(partial)
    expect(failed.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'failed' })
    expect(JSON.stringify([...before, ...failed])).not.toContain(fakeKey)
    expect(JSON.stringify([...before, ...failed])).not.toContain('fakeBearerValue')
    expect(mapper.map(claudeResultSuccess('late-success', partial))).toEqual([])
  })

  it('redacts configured secrets and credential-shaped text across split deltas and error strings', () => {
    const secret = 'fixture-secret-value-9f8e7d6c'
    const redactor = new ClaudeRedactor([secret])
    const sample = `prefix ${secret} Bearer fakeBearerToken123 sk-ant-NOTAREALKEY0123456789 api_key=fakeValue`
    const clean = redactor.redact(sample)
    expect(clean).not.toContain(secret)
    expect(clean).not.toContain('fakeBearerToken123')
    expect(clean).not.toContain('NOTAREALKEY0123456789')
    expect(clean).not.toContain('fakeValue')
    expect(clean).toContain('Bearer [REDACTED]')

    const mapper = new ClaudeMessageMapper(1, 'turn-redact', redactor)
    const raw = 'x'.repeat(40) + 'Bearer fakeBearerToken123 ' + `and ${secret} plus ` + 'sk-ant-NOTAREALKEY0123456789'
    const chunks = ['x'.repeat(40) + 'Bear', 'er fakeBearerToken123 ', `and ${secret} plus sk-ant-`, 'NOTAREALKEY0123456789']
    const events: ClaudeEvent[] = []
    events.push(...mapper.map(claudeStreamMessageStart('redact-start')))
    for (const [index, chunk] of chunks.entries()) {
      events.push(...mapper.map(claudeTextDelta(`partial-${index}`, chunk)))
    }
    events.push(...mapper.map(claudeStreamMessageStop('redact-stop')))
    events.push(...mapper.map(claudeResultSuccess('result', raw)))
    expect(deltaText(events)).toBe(redactor.redact(raw))
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain('fakeBearerToken123')
    expect(serialized).not.toContain('NOTAREALKEY0123456789')
    expect(events.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'completed' })
  })

  it('bounds streamed text by assistant message and reconciles only the last text-bearing segment', () => {
    const mapper = new ClaudeMessageMapper(2, 'turn-segmented')
    const pre = 'Checking the fixture before the tool call. '
    const answer = 'The tool finished; here is the final answer.'
    const events: ClaudeEvent[] = []
    events.push(...mapper.map(claudeStreamMessageStart('msg1-start')))
    events.push(...mapper.map(claudeTextDelta('msg1-delta', pre)))
    events.push(...mapper.map(claudeStreamMessageStop('msg1-stop')))
    events.push(...mapper.map(claudeAssistantText('assistant-1', pre)))
    expect(deltaText(events)).toBe(pre)

    events.push(...mapper.map(claudeStreamMessageStart('msg2-start')))
    events.push(...mapper.map(claudeTextDelta('msg2-delta', answer)))
    events.push(...mapper.map(claudeStreamMessageStop('msg2-stop')))
    events.push(...mapper.map(claudeAssistantText('assistant-2', answer)))
    // result.result carries only the final assistant message, not pre-tool
    // prose from the earlier message.
    events.push(...mapper.map(claudeResultSuccess('result-segmented', answer)))
    expect(deltaText(events)).toBe(pre + answer)
    expect(events.at(-1)).toEqual({
      kind: 'turn-finished', generation: 2, turnId: 'turn-segmented', outcome: 'completed',
    })
    expect(mapper.finished).toBe(true)
    expect(mapper.map(claudeResultSuccess('result-duplicate', 'ignored'))).toEqual([])

    // A contradiction in the final segment is still outcome-unknown even when
    // the pre-tool segment was emitted earlier.
    const divergent = new ClaudeMessageMapper(1, 'turn-segmented-divergent')
    const partial: ClaudeEvent[] = []
    partial.push(...divergent.map(claudeStreamMessageStart('bad-start-1')))
    partial.push(...divergent.map(claudeTextDelta('bad-pre', pre)))
    partial.push(...divergent.map(claudeStreamMessageStop('bad-stop-1')))
    partial.push(...divergent.map(claudeStreamMessageStart('bad-start-2')))
    partial.push(...divergent.map(claudeTextDelta('bad-answer', answer)))
    partial.push(...divergent.map(claudeStreamMessageStop('bad-stop-2')))
    const mismatch = divergent.map(claudeResultSuccess('bad-result', 'A different final answer.'))
    expect(deltaText([...partial, ...mismatch])).toBe(pre + answer)
    expect(mismatch.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'outcome-unknown' })
  })

  it('only emits deltas inside message_start/stop and latches boundary violations as outcome-unknown', () => {
    {
      const mapper = new ClaudeMessageMapper(1, 'turn-orphan-before-start')
      expect(mapper.map(claudeTextDelta('orphan-before', 'orphan before start MUST NOT APPEAR'))).toEqual([])
      const events: ClaudeEvent[] = []
      events.push(...mapper.map(claudeStreamMessageStart('proper-start')))
      events.push(...mapper.map(claudeTextDelta('proper-delta', 'Valid final answer.')))
      events.push(...mapper.map(claudeStreamMessageStop('proper-stop')))
      events.push(...mapper.map(claudeResultSuccess('proper-result', 'Valid final answer.')))
      expect(deltaText(events)).toBe('Valid final answer.')
      expect(events.at(-1)).toEqual({
        kind: 'turn-finished', generation: 1, turnId: 'turn-orphan-before-start', outcome: 'outcome-unknown',
      })
    }
    {
      const mapper = new ClaudeMessageMapper(1, 'turn-orphan-after-stop')
      const pre = 'Bounded pre-tool prose. '
      const answer = 'Bounded final answer.'
      const events: ClaudeEvent[] = []
      events.push(...mapper.map(claudeStreamMessageStart('first-start')))
      events.push(...mapper.map(claudeTextDelta('first-delta', pre)))
      events.push(...mapper.map(claudeStreamMessageStop('first-stop')))
      expect(mapper.map(claudeTextDelta('orphan-after-stop', 'orphan after stop MUST NOT APPEAR'))).toEqual([])
      events.push(...mapper.map(claudeStreamMessageStart('second-start')))
      events.push(...mapper.map(claudeTextDelta('second-delta', answer)))
      events.push(...mapper.map(claudeStreamMessageStop('second-stop')))
      events.push(...mapper.map(claudeResultSuccess('second-result', answer)))
      expect(deltaText(events)).toBe(pre + answer)
      expect(JSON.stringify(events)).not.toContain('MUST NOT APPEAR')
      expect(events.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'outcome-unknown' })
    }
    {
      // A result arriving while the message is still open means message_stop
      // was missing: flush the bounded text but never report completion.
      const mapper = new ClaudeMessageMapper(1, 'turn-missing-stop')
      const events: ClaudeEvent[] = []
      events.push(...mapper.map(claudeStreamMessageStart('open-start')))
      events.push(...mapper.map(claudeTextDelta('open-delta', 'Unfinished message without stop.')))
      events.push(...mapper.map(claudeResultSuccess('open-result', 'Unfinished message without stop.')))
      expect(deltaText(events)).toBe('Unfinished message without stop.')
      expect(events.at(-1)).toMatchObject({ kind: 'turn-finished', outcome: 'outcome-unknown' })
    }
  })
})
