import { describe, expect, it } from 'vitest'
import type {
  CanUseTool,
  Options,
  PermissionResult,
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type {
  ClaudePermissionHandler,
  ClaudePermissionResult,
  ClaudeSdkMessage,
  ClaudeSdkQueryInterop,
  ClaudeTransportSession,
} from '../src/claude/port.ts'

type Assert<T extends true> = T
type Extends<From, To> = [From] extends [To] ? true : false

// Compile-only checks against the locked public SDK declarations. These do not
// load sdk.mjs, locate the Claude binary, read credentials or spawn a process.
export type ClaudeSdkCompileContract = [
  Assert<Extends<ClaudeSdkMessage, SDKMessage>>,
  Assert<Extends<SDKMessage, ClaudeSdkMessage>>,
  Assert<Extends<ClaudePermissionHandler, CanUseTool>>,
  Assert<Extends<CanUseTool, ClaudePermissionHandler>>,
  Assert<Extends<ClaudePermissionResult, PermissionResult>>,
  Assert<Extends<PermissionResult, ClaudePermissionResult>>,
  Assert<Extends<ClaudeSdkQueryInterop, true>>,
  Assert<Extends<Query, AsyncIterable<SDKMessage>>>,
  Assert<Extends<Query['close'], ClaudeTransportSession['close']>>,
  Assert<Extends<Query['interrupt'], ClaudeTransportSession['interrupt']>>,
  Assert<Extends<Pick<Options, 'cwd' | 'canUseTool' | 'includePartialMessages' | 'resume' | 'forkSession' |
    'abortController' | 'permissionMode' | 'tools' | 'allowedTools' | 'disallowedTools'>, Options>>,
]

describe('locked Claude Agent SDK public type contract', () => {
  it('matches the internal port aliases without a runtime SDK import', () => {
    const compileOnly: ClaudeSdkCompileContract = [
      true, true, true, true, true, true, true, true, true, true, true,
    ]
    expect(compileOnly.every(Boolean)).toBe(true)
  })
})
