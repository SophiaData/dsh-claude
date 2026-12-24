/**
 * Internal M2 adapter port — NOT a DSH Host API and not exported from the
 * package. The only SDK imports are type-only compatibility checks against
 * the locked public declarations. No SDK, CLI, credential or subprocess is
 * constructed or executed by this slice.
 *
 * A future real transport is responsible for configuring the SDK so every
 * tool passes through `onPermissionRequest` before execution, forwarding
 * partial text (`includePartialMessages: true`), and proving process exit.
 * Calling Query.close() is not, by itself, proof that the process is gone.
 */
import type {
  CanUseTool,
  PermissionResult,
  Query,
  SDKMessage,
} from '@anthropic-ai/claude-agent-sdk'
import type { RuntimePermissionPolicy } from '../contract.ts'

export type ClaudeSdkMessage = SDKMessage
export type ClaudePermissionHandler = CanUseTool
export type ClaudePermissionResult = PermissionResult
export type ClaudeSdkQueryInterop = Query extends {
  interrupt(): Promise<unknown>
  close(): void
} & AsyncIterable<SDKMessage> ? true : never

/**
 * Provider-owned recovery material for the first structured adapter. It is an
 * internal reference, not a bearer token, and is never derived from env vars
 * or credentials. `permissionPolicy` is the effective policy frozen at open.
 */
export interface ClaudeSessionRef {
  readonly sessionId: string
  readonly workingDirectory: string
  readonly permissionPolicy: RuntimePermissionPolicy
}

export type ClaudeLaunchMode =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'resume'; readonly ref: ClaudeSessionRef }

export interface ClaudeTransportLaunch {
  readonly mode: ClaudeLaunchMode
  readonly workingDirectory: string
  readonly permissionPolicy: RuntimePermissionPolicy
  /** The SDK must call this before every tool execution; deny/ask must never bypass it. */
  readonly onPermissionRequest: ClaudePermissionHandler
}

export type ClaudeTransportExit =
  | { readonly kind: 'exited' }
  | { readonly kind: 'unknown'; readonly reason: string }

/**
 * A future real implementation wraps one SDK query/process. `submit` resolves
 * only after delivery to the SDK input stream; rejection is ambiguous because
 * the prompt may already have been accepted. When `exit` settles it resolves
 * only with positive process-exit evidence or an explicit unknown result. It
 * should settle even when the async iterator stays open, and no frame is
 * processed after it settles. The port does not require `exit` to settle:
 * without exit evidence the cleanup/settlement observer may stay pending.
 * Adapter start()/initialization failures reject without waiting for teardown
 * or exit settlement. An unknown exit also requests forced teardown.
 * `interrupt`, `terminate` and `close` are requests, not proof; their promises
 * are handled as best-effort signals only and may reject or hang without
 * blocking exit settlement or start() failure rejection.
 */
export interface ClaudeTransportSession extends AsyncIterable<ClaudeSdkMessage> {
  submit(prompt: string): Promise<void>
  interrupt(): Promise<unknown>
  /**
   * Force-stop the owned process tree. Resolving proves only that a stop was
   * requested, never that the process exited. If exit evidence becomes
   * available after a refusal or missing observation, `exit` settles as
   * explicit unknown. The adapter does not require start() failure to wait for
   * `exit`; the cleanup observer may remain pending when `exit` never settles.
   */
  terminate(): Promise<unknown>
  close(): void | Promise<void>
  readonly exit: Promise<ClaudeTransportExit>
}

export interface ClaudeTransport {
  launch(input: ClaudeTransportLaunch): Promise<ClaudeTransportSession>
}

/**
 * Synchronous, Host-supplied single-writer fence for this internal slice.
 * `isCurrent(g)` must be false for every older generation after a new owner is
 * granted. It is an injected test port, not a durable DSH lease: production
 * use requires a Host-owned authority that persists the current generation
 * across windows and process restarts. The adapter consults it before
 * conversational side effects (launch, submit, allowing a tool, interrupt).
 * Explicit `terminate()` cleanup is still allowed after revocation.
 */
export interface ClaudeWriteAuthority {
  isCurrent(generation: number): boolean
}

/** Structured internal control commands; not the M1 wire protocol or a Host RPC. */
export type ClaudeCommand =
  | {
    readonly kind: 'command.submit'
    readonly commandId: string
    readonly generation: number
    readonly prompt: string
  }
  | {
    readonly kind: 'command.approval-decide'
    readonly commandId: string
    readonly generation: number
    readonly turnId: string
    readonly approvalId: string
    readonly decision: 'approve' | 'deny'
  }
  | { readonly kind: 'command.cancel'; readonly commandId: string; readonly generation: number }
  | { readonly kind: 'command.release'; readonly commandId: string; readonly generation: number }

export type ClaudeRejectCode =
  | 'command-id-reused'
  | 'stale-generation'
  | 'not-connected'
  | 'turn-active'
  | 'no-active-turn'
  | 'cancellation-pending'
  | 'release-pending'
  | 'cleanup-pending'
  | 'approval-not-found'
  | 'approval-already-resolved'
  | 'not-quiescent'
  | 'unresolved-outcome'
  | 'released'

interface ClaudeReceiptBase {
  readonly commandId: string
  readonly generation: number
}

/** Structured command receipts. Quiescence is an event, never this receipt alone. */
export type ClaudeCommandReceipt =
  | (ClaudeReceiptBase & { readonly status: 'accepted'; readonly turnId?: string })
  | (ClaudeReceiptBase & { readonly status: 'completed' })
  | (ClaudeReceiptBase & { readonly status: 'rejected'; readonly code: ClaudeRejectCode })
  | (ClaudeReceiptBase & {
    readonly status: 'outcome-unknown'
    readonly reason: 'acceptance-unknown' | 'completion-unknown'
  })

interface ClaudeEventBase {
  readonly generation: number
}

interface ClaudeTurnEventBase extends ClaudeEventBase {
  readonly turnId: string
}

/** Internal structured events. They are deliberately not RuntimeEvent wire messages yet. */
export type ClaudeEvent =
  | (ClaudeEventBase & {
    readonly kind: 'session-ready'
    readonly session: ClaudeSessionRef
    readonly resumed: boolean
  })
  | (ClaudeTurnEventBase & {
    readonly kind: 'turn-started'
    readonly submitCommandId: string
  })
  | (ClaudeTurnEventBase & { readonly kind: 'text-delta'; readonly delta: string })
  | (ClaudeTurnEventBase & {
    readonly kind: 'approval-requested'
    readonly approvalId: string
    readonly toolUseId: string
    readonly toolName: string
  })
  | (ClaudeTurnEventBase & {
    readonly kind: 'approval-resolved'
    readonly approvalId: string
    readonly decision: 'approved' | 'denied' | 'expired' | 'cancelled'
    readonly decisionCommandId?: string
  })
  | (ClaudeTurnEventBase & {
    readonly kind: 'tool-started'
    readonly toolUseId: string
    readonly toolName: string
  })
  | (ClaudeTurnEventBase & {
    readonly kind: 'tool-completed'
    readonly toolUseId: string
    readonly outcome: 'completed' | 'failed' | 'denied' | 'cancelled' | 'outcome-unknown'
  })
  | (ClaudeTurnEventBase & { readonly kind: 'cancel-observed'; readonly cancelCommandId: string })
  | (ClaudeTurnEventBase & {
    readonly kind: 'turn-finished'
    readonly outcome: 'completed' | 'failed' | 'cancelled' | 'outcome-unknown'
  })
  | (ClaudeEventBase & { readonly kind: 'quiescent' })
