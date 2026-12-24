/**
 * Test-only fake SDK transport. It executes no SDK, CLI, process or network.
 * Raw frames are deliberately minimal objects cast to the public SDKMessage
 * union; the separate type-contract test checks the real locked declarations.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type {
  ClaudePermissionHandler,
  ClaudeTransport,
  ClaudeTransportExit,
  ClaudeTransportLaunch,
  ClaudeTransportSession,
} from '../src/claude/port.ts'

export interface FakeClaudeBehavior {
  readonly autoInit?: boolean
  readonly init?: { readonly sessionId?: string; readonly cwd?: string }
  readonly onSubmit?: (session: FakeClaudeSession, prompt: string) => void | Promise<void>
  readonly onInterrupt?: (session: FakeClaudeSession) => void | Promise<void>
  readonly onTerminate?: (session: FakeClaudeSession) => void | Promise<void>
  readonly onClose?: (session: FakeClaudeSession) => void | Promise<void>
}

export class FakeClaudeSession implements ClaudeTransportSession {
  readonly launch: ClaudeTransportLaunch
  readonly prompts: string[] = []
  readonly abortController = new AbortController()
  interruptCalls = 0
  terminateCalls = 0
  closeCalls = 0
  readonly exit: Promise<ClaudeTransportExit>
  readonly #behavior: FakeClaudeBehavior
  readonly #queue: SDKMessage[] = []
  readonly #wake: Array<() => void> = []
  #ended = false
  #failure: unknown = null
  #exitSettled = false
  #resolveExit!: (exit: ClaudeTransportExit) => void

  constructor(launch: ClaudeTransportLaunch, behavior: FakeClaudeBehavior) {
    this.launch = launch
    this.#behavior = behavior
    this.exit = new Promise<ClaudeTransportExit>(resolve => { this.#resolveExit = resolve })
  }

  get permissionHandler(): ClaudePermissionHandler { return this.launch.onPermissionRequest }

  push(message: SDKMessage): void {
    if (this.#ended) throw new Error('fake transport stream already ended')
    this.#queue.push(message)
    this.#signal()
  }

  endStream(): void {
    this.#ended = true
    this.#signal()
  }

  failStream(error: Error): void {
    this.#failure = error
    this.#signal()
  }

  resolveExit(kind: ClaudeTransportExit['kind'] = 'exited'): void {
    if (this.#exitSettled) return
    this.#exitSettled = true
    this.#resolveExit(kind === 'exited' ? { kind: 'exited' } : { kind: 'unknown', reason: 'fake exit evidence unavailable' })
  }

  finish(kind: ClaudeTransportExit['kind'] = 'exited'): void {
    this.endStream()
    this.resolveExit(kind)
  }

  async submit(prompt: string): Promise<void> {
    this.prompts.push(prompt)
    await this.#behavior.onSubmit?.(this, prompt)
  }

  async interrupt(): Promise<unknown> {
    this.interruptCalls += 1
    await this.#behavior.onInterrupt?.(this)
    return undefined
  }

  async terminate(): Promise<void> {
    this.terminateCalls += 1
    if (this.#behavior.onTerminate) {
      await this.#behavior.onTerminate(this)
    } else {
      this.finish('exited')
    }
  }

  async close(): Promise<void> {
    this.closeCalls += 1
    if (this.#behavior.onClose) {
      await this.#behavior.onClose(this)
    } else {
      this.finish('exited')
    }
  }

  requestPermission(toolName: string, toolUseId: string, input: Record<string, unknown> = {}):
  ReturnType<ClaudePermissionHandler> {
    return this.launch.onPermissionRequest(toolName, input, {
      signal: this.abortController.signal,
      toolUseID: toolUseId,
      requestId: `fake-request-${toolUseId}`,
    })
  }

  async *[Symbol.asyncIterator](): AsyncIterableIterator<SDKMessage> {
    while (true) {
      if (this.#failure !== null) throw this.#failure
      const next = this.#queue.shift()
      if (next !== undefined) {
        yield next
        continue
      }
      if (this.#ended) return
      await new Promise<void>(resolve => { this.#wake.push(resolve) })
    }
  }

  #signal(): void {
    for (const wake of this.#wake.splice(0)) wake()
  }
}

export class FakeClaudeTransport implements ClaudeTransport {
  readonly launches: ClaudeTransportLaunch[] = []
  readonly sessions: FakeClaudeSession[] = []
  readonly #behavior: FakeClaudeBehavior
  #nextSession = 0

  constructor(behavior: FakeClaudeBehavior = {}) {
    this.#behavior = behavior
  }

  async launch(input: ClaudeTransportLaunch): Promise<FakeClaudeSession> {
    this.launches.push(input)
    this.#nextSession += 1
    const session = new FakeClaudeSession(input, this.#behavior)
    this.sessions.push(session)
    if (this.#behavior.autoInit !== false) {
      const expected = input.mode.kind === 'resume' ? input.mode.ref.sessionId : `fake-sdk-session-${this.#nextSession}`
      session.push(claudeInit(
        this.#behavior.init?.sessionId ?? expected,
        this.#behavior.init?.cwd ?? input.workingDirectory,
      ))
    }
    return session
  }
}

export function claudeInit(sessionId: string, cwd: string): SDKMessage {
  return { type: 'system', subtype: 'init', session_id: sessionId, cwd } as unknown as SDKMessage
}

export function claudeTextDelta(uuid: string, text: string, parentToolUseId: string | null = null): SDKMessage {
  return {
    type: 'stream_event',
    uuid,
    session_id: 'fake-sdk-session',
    parent_tool_use_id: parentToolUseId,
    event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  } as unknown as SDKMessage
}

export function claudeAssistantText(uuid: string, text: string): SDKMessage {
  return {
    type: 'assistant', uuid, session_id: 'fake-sdk-session', parent_tool_use_id: null,
    message: {
      id: 'assistant-message', type: 'message', role: 'assistant', model: 'fake-model',
      content: [{ type: 'text', text, citations: null }], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  } as unknown as SDKMessage
}

export function claudeStreamMessageStart(uuid: string): SDKMessage {
  return {
    type: 'stream_event', uuid, session_id: 'fake-sdk-session', parent_tool_use_id: null,
    event: { type: 'message_start', message: { id: `fake-message-${uuid}`, role: 'assistant' } },
  } as unknown as SDKMessage
}

export function claudeStreamMessageStop(uuid: string): SDKMessage {
  return {
    type: 'stream_event', uuid, session_id: 'fake-sdk-session', parent_tool_use_id: null,
    event: { type: 'message_stop' },
  } as unknown as SDKMessage
}

export function claudeAssistantToolUse(uuid: string, toolUseId: string, name: string): SDKMessage {
  return {
    type: 'assistant', uuid, session_id: 'fake-sdk-session', parent_tool_use_id: null,
    message: {
      id: 'assistant-tool-message', type: 'message', role: 'assistant', model: 'fake-model',
      content: [{ type: 'tool_use', id: toolUseId, name, input: { fake: true } }], stop_reason: null,
      stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
    },
  } as unknown as SDKMessage
}

export function claudeResultSuccess(uuid: string, result: string): SDKMessage {
  return {
    type: 'result', subtype: 'success', uuid, session_id: 'fake-sdk-session',
    is_error: false, result, stop_reason: 'end_turn',
  } as unknown as SDKMessage
}

export function claudeResultError(uuid: string, errors: readonly string[] = []): SDKMessage {
  return {
    type: 'result', subtype: 'error_during_execution', uuid, session_id: 'fake-sdk-session',
    is_error: true, errors: [...errors],
  } as unknown as SDKMessage
}

export function claudeToolResult(toolUseId: string, isError: boolean, content = 'fake result'): SDKMessage {
  return {
    type: 'user', uuid: `fake-tool-result-${toolUseId}`, session_id: 'fake-sdk-session',
    parent_tool_use_id: null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content }],
    },
  } as unknown as SDKMessage
}

export function claudePlainUser(text: string): SDKMessage {
  return {
    type: 'user', uuid: 'fake-plain-user', session_id: 'fake-sdk-session', parent_tool_use_id: null,
    message: { role: 'user', content: text },
  } as unknown as SDKMessage
}
