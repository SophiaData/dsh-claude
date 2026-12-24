# Internal Claude adapter slice (M2 prototype, not Host integration)

**Status:** a private, unexported mapping/transport prototype. It is not a
`RuntimeProvider`, not an installed preset, not a DSH Agent backend and not
evidence that Claude produces any of these events. No SDK runtime, Claude
binary, credentials, child process or network is used by this slice.

The only external-framework relationship is a compile-time check against the
root-locked public `@anthropic-ai/claude-agent-sdk@0.3.247` declarations:
`ClaudeTransport`, `ClaudePermissionHandler` and message types use `import
type`; the boundary test rejects a runtime SDK import in these files. CI runs
typecheck plus a fake-transport matrix only.

## Modules (not package exports)

| File | Responsibility |
| --- | --- |
| `src/claude/port.ts` | Internal `ClaudeTransport`, `ClaudeTransportSession` (including `terminate()`), injected `ClaudeWriteAuthority`, `ClaudeSessionRef`, structured control commands, receipts and events. |
| `src/claude/mapper.ts` | Pure permission gate, SDK `system/init` and tool-result readers, secret redactor and per-turn message mapper. No I/O or clock. |
| `src/claude/adapter.ts` | Stateful coordinator driven only by an injected `ClaudeTransport`, required explicit generation, injected Host `ClaudeWriteAuthority` and optional bounded cancel timer. It tracks one active turn, approvals, tools, command idempotency and independent cleanup. |

These are prototype boundaries, not new DSH APIs. The M1 wire contract and
implementation were already reviewed and frozen in its own draft PR; this
slice does not alter them.

## What the prototype enforces

### Session identity and restore

- `system/init` is per-turn metadata, not a process-start handshake. The Query
  launch directory is the immutable session binding and permission root in
  `sessionRef.workingDirectory`; CLI-reported cwd may change after a foreground
  Bash `cd`, including on a resumed session. Such a change updates only
  `adapter.reportedWorkingDirectory` and never replaces the launch cwd.
- The first fresh init must report the requested launch cwd. The first resume
  init must report the persisted `sessionId`; its reported cwd is metadata
  only. Every later init must keep the session id accepted by that Query's
  first init; a different/malformed identity closes the transport without
  another `session-ready`. `session-ready` is emitted exactly once.
- A requested restore is checked before any launch: original `sessionId`,
  requested launch working directory and complete permission policy must match
  exactly. Mismatch rejects with `resume-mismatch` and performs zero transport
  launches.
- A rejected or mismatched restore never silently falls back to another
  conversation. Starting fresh is an explicit separate adapter with a new
  caller-supplied generation and authority.
- Generation and `ClaudeWriteAuthority` are mandatory; there is no default
  generation. The adapter consults the Host-injected authority before
  transport launch, submit, allowing a tool and issuing cancel interrupt. Once
  revoked, old adapters reject commands as `stale-generation` and deny late
  permission callbacks even if their local generation label still matches.
  Events remain generation-tagged; the Host must discard events from a
  non-current generation. This injected synchronous port is **not** a durable
  DSH lease: real persistence across windows/restarts and Host enforcement
  remain upstream work.

### Permissions and tool lifecycle

- `disabled` and tools absent from the `approval-required` allowlist are
  denied before `approval-requested`, before any `tool-started`, and never
  reach an allow result. They produce a negative `tool-completed` (`denied`).
- A listed tool request remains pending. `approve` emits the matching
  `approval-resolved` and then exactly one `tool-started`; only then is the
  SDK permission callback resolved `allow`. `deny`, expiry and cancellation
  never start the tool and resolve the callback `deny`.
- Approval allow also re-checks the same generation's authority, ready state,
  release/cleanup state and that the turn was not cancelled. A callback that
  arrives after an accepted cancel is denied before any pending approval is
  created; late decisions and fabricated IDs are rejected without an allow or
  new tool lifecycle event. While cancellation is pending, new submits are
  refused as `cancellation-pending`.
- An approval decision must match the active `turnId` and `approvalId` in the
  same generation. Wrong-turn, late and malformed decisions have no effect.
  Duplicate callback while pending reuses one decision; duplicate pending
  tool result cannot create another completion.
- Tool input and tool result content are deliberately not copied into events:
  only tool name, opaque tool-use ID, approval ID and terminal outcome survive.
- The real transport is still responsible for ensuring the SDK calls the
  permission handler before **every** tool, including tools whose default
  permission rules might otherwise auto-allow them. This slice does not prove
  that an SDK `Options` configuration achieves that coverage.

### Text and result mapping

- Streamed text is bounded by assistant `message_start`/`message_stop` events.
  All top-level assistant text segments may be emitted as `text-delta`, while
  only the last text-bearing assistant message is reconciled with
  `result.result`. Pre-tool prose in an earlier message therefore does not
  cause a false `outcome-unknown` for a normal tool-use turn. A delta after
  `message_stop` without a new `message_start`, a delta before the first
  `message_start`, an overlapping start, or a result while a message is still
  open is ignored where applicable and latches a boundary violation. A success
  result after any boundary violation finishes `outcome-unknown`; there is no
  implicit fixture segment that could become the final answer.
- Duplicate partial UUIDs, subagent frames (`parent_tool_use_id != null`) and
  duplicate complete assistant text are ignored. A successful final result is
  emitted once if no streamed text existed, and never appended again when it
  merely repeats streamed text.
- If a successful result contradicts the final text segment, the mapper does
  not claim `completed`: it emits `turn-finished` with `outcome-unknown`.
- Error results normally emit `turn-finished` with `failed` (or `cancelled`
  when the Host explicitly cancelled that turn). If a stream boundary
  violation or redaction divergence was also observed, the more conservative
  `outcome-unknown` is reported. Raw error strings are never copied.
- All frames after a finished turn, including late deltas, duplicate results
  and late tool results, are ignored. A turn is one active writer; duplicate
  submit IDs reuse their original receipt/send, and changed payload with the
  same ID is refused.

### Cancellation, loss and quiescence

- `command.cancel` returns `accepted` and emits `cancel-observed`; neither is
  quiescence. Cancel resolves a still-pending approval as cancelled, fails
  closed for new callbacks/decisions and asks the transport to interrupt once.
  It does **not** synthesize a completed running tool: without an actual SDK
  tool result, process exit closes it as `outcome-unknown`.
- The bounded grace timer (default 5000 ms) is installed when interrupt is
  issued, before awaiting its promise. If `interrupt()` rejects, never settles,
  or the grace expires before confirmed exit, the adapter escalates to forced
  termination and closes the transport. A successful interrupt receipt still
  never emits `quiescent`. The timer is injectable so tests use deterministic
  callbacks; a callback after terminal finalization is inert. If revocation
  happened mid-cancel, no further interrupt control write is sent to the stale
  conversation, but termination of the adapter's own process remains allowed
  as cleanup.
- The injected transport's `exit` observation is the terminal fence. It need
  not wait for the async iterator to end: once exit settles, finalization
  settles the active turn/tools, and all later SDK frames (including a late
  init or queued stream frames) are ignored even if the iterator stays open.
  An in-flight `submit` races this exit signal: it settles its own
  `outcome-unknown / completion-unknown` receipt and clears pending work
  before finalization may proceed, even if the transport send promise never
  settles. Quiescence is emitted only when `exit` reported confirmed process
  exit and no active turn/tool or in-flight submit remains. A transport
  exception text, an interrupt response, `terminate()` or `Query.close()`
  resolution alone is never proof.
- Unknown exit means the process may still be alive, so observing it requests
  the shared single-flight forced teardown before finalization, including when
  exit arrives before `session-ready`. A later public `terminate()` returns
  `cleanup-unknown` without issuing a second request.
- Confirmed exit with no result emits `turn-finished` (`cancelled` only for an
  explicit cancellation, otherwise `outcome-unknown`) before `quiescent`.
  Unknown exit evidence never emits `quiescent`.
- Once `exit` is observed, `waitForSettled()` always settles to `'quiescent'`
  or `'cleanup-unknown'`; without any exit observation it may stay pending.
  `waitForQuiescence()` resolves only with confirmed exit; once finalization
  ends with unknown exit, current and future callers reject with
  `ClaudeAdapterError('quiescence-unknown')` instead of waiting forever.
- If `transport.submit` rejects, delivery is ambiguous: the receipt is
  `outcome-unknown / acceptance-unknown`, no turn is published, buffered SDK
  frames are discarded, the command ID is never resent, and new commands are
  blocked as `unresolved-outcome`. If submit was accepted and the stream is
  later lost, completion becomes `outcome-unknown` and retries return the
  original receipt without another send. After confirmed exit, fresh work is
  `not-connected`.
- An in-flight `session.submit()` counts as pending work: `release` is refused
  with `not-quiescent` until delivery settles. Submit races the transport send
  promise with the exit terminal signal. A rejecting send yields
  `outcome-unknown / acceptance-unknown`; exit-first or a successful delivery
  followed by changed release, cleanup (`terminate`), phase, session, exit or
  authority yields `outcome-unknown / completion-unknown`. Both store the
  receipt, set the unresolved outcome, discard buffered frames and never emit
  `turn-started` or an accepted receipt. A late resolution/rejection of the
  losing send promise is ignored without an unhandled rejection; retrying the
  command ID returns the stored receipt and never sends again. Release after
  cleanup began is `cleanup-pending`; submit during release is `release-pending`.
- `release` is refused while a turn/tool/submit is active or unresolved.
  Otherwise it requests close best-effort and waits for the authoritative exit
  observation, not for the close promise to resolve. It returns `completed`
  only if quiescence is confirmed; unknown exit yields
  `outcome-unknown / completion-unknown`. A hanging or rejecting close promise
  cannot block finalization once exit is observed.
- `terminate()` is a separate idempotent cleanup API, not a command receipt.
  It and cancel escalation share one single-flight request for forced
  termination and one for close, even when `release` is refused due to an
  unresolved outcome or write authority was revoked. Calls are launched
  best-effort without awaiting the cleanup promises; rejection or a promise
  that never settles cannot block settlement of a confirmed/unknown exit.
  `terminate()` waits only for the exit observation and returns
  `{ status: 'quiescent' }` only for confirmed evidence, else
  `{ status: 'cleanup-unknown' }`. It never clears the stored unresolved
  outcome or re-enables writes. If the transport never supplies an `exit`
  observation, this settlement observation remains pending: the port does not
  require `exit` to settle, although `start()` failure rejection never waits
  for it.
- After a launch succeeds, every failed initialization path uses the same
  single-flight forced cleanup without waiting on its promises: fresh/resume
  init mismatch, authority lost during initialization, reader ending before
  `session-ready`. These pre-ready failures reject `start()`, so the caller
  receives no adapter with which to request cleanup; only `close` would leave
  the owned process alive when close rejects, hangs or returns without exit.
  After requesting that best-effort teardown, `start()` rejects promptly
  without waiting for teardown promises or exit finalization; background
  reader/exit observers still absorb rejection and record terminal state if
  evidence arrives later. A later init changing the accepted session id
  happens after `start()` already returned an adapter: it does not reject that
  earlier start Promise, but triggers the same single-flight forced cleanup
  and terminal observation.

### Redaction limits

Known secrets explicitly supplied for redaction, common Bearer/API-key-shaped
values and key/value credential patterns are scrubbed before events leave the
adapter. Text deltas withhold a bounded tail so a marker split across SDK
chunks is not emitted in raw form; each assistant segment flushes its own
withheld tail at `message_stop`/`message_start`/result. This is defence in
depth, not a guarantee for arbitrary unregistered secrets or every provider
encoding; real credentials are never used in fixtures or stored in receipts.

## Evidence boundary

Tests use `FakeClaudeTransport`, a `FixtureWriteAuthority` and a manual cancel
timer only. They model duplicate/out-of-order frames, strict message boundaries
with orphan deltas and missing stops, multi-segment text across a tool call,
allow/deny/expiry, cancellation at both phases, late callbacks and decisions
after cancel and after revocation, interrupt rejection/hanging and grace
expiry, hanging or rejecting terminate/close promises, single-flight escalation
concurrent with public `terminate()`, exit observation with an iterator that
never closes (confirmed and unknown), forced-termination failure with unknown
exit, pending waiters, in-flight submit versus release/cleanup/revocation,
unresolved cleanup, duplicate/revoked generations, per-turn cwd changes,
exact/mismatched restore, malformed init, initialization failure with hanging
or rejecting close and terminating exit, delayed/never-settling submit raced
by confirmed/unknown exit, late send resolution, unexpected work failure and
split-delta redaction, unknown exit triggering forced cleanup before/after
ready, and initialization failure returning promptly even while terminate,
close and exit never settle. Passing proves the prototype's state machine and
type-level compatibility with the locked declarations, not real SDK behavior.

The required evidence, authorization gates and per-row pass criteria for a
future real transport are defined in [the live acceptance matrix](claude-live-acceptance-matrix.md).
Every live row is `NOT RUN`; this prototype implies no live authorization or
real SDK/process evidence.

Still unverified and outside this slice:

- real Claude SDK/CLI startup, authentication, initialization and actual
  structured frame variants for every covered path;
- whether production SDK settings route every executed tool through the
  permission callback, and whether tool execution can start before it;
- real interrupt timing, termination, process-tree/orphan cleanup and durable
  resume across OS process boundaries, and a durable Host-owned write lease
  that fences old windows/processes (the injected authority here is a port);
- a real DSH Host choosing this executor, persisting ownership/cursors,
  rendering structured events, suppressing its own native model loop, and
  preventing a second model call. No Host/UI/preset integration is included.

M2 remains incomplete until authorized isolated-environment evidence covers
real text, tool refusal/approval, cancellation quiescence, reconnect/restore
and zero leftover writer/process. Mock success is not that evidence.
