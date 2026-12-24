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
| `src/claude/port.ts` | Internal `ClaudeTransport`, `ClaudeTransportSession`, `ClaudeSessionRef`, structured control commands, receipts and events. |
| `src/claude/mapper.ts` | Pure permission gate, SDK `system/init` and tool-result readers, secret redactor and per-turn message mapper. No I/O or clock. |
| `src/claude/adapter.ts` | Stateful coordinator driven only by an injected `ClaudeTransport`. It tracks the session generation, one active turn, approvals, tools and command idempotency. |

These are prototype boundaries, not new DSH APIs. The M1 wire contract and
implementation were already reviewed and frozen in its own draft PR; this
slice does not alter them.

## What the prototype enforces

### Session identity and restore

- Only an SDK `system/init` establishes `sessionId`, `cwd` and the frozen
  policy. `session-ready` is emitted once; a repeated identical init is
  ignored, while changed identity closes the transport without another ready.
- A requested restore is checked before any launch: original `sessionId`,
  working directory and complete permission policy must match exactly.
  Mismatch rejects with `resume-mismatch` and performs zero transport launches.
- A restore launch must return the original SDK session ID and directory in
  init. A wrong ID/directory rejects and closes the launched transport without
  emitting `session-ready`. A fresh session with the wrong directory is
  likewise refused.
- A rejected or mismatched restore never silently falls back to another
  conversation. Starting fresh is an explicit separate adapter with a new
  caller-supplied generation.

### Permissions and tool lifecycle

- `disabled` and tools absent from the `approval-required` allowlist are
  denied before `approval-requested`, before any `tool-started`, and never
  reach an allow result. They produce a negative `tool-completed` (`denied`).
- A listed tool request remains pending. `approve` emits the matching
  `approval-resolved` and then exactly one `tool-started`; only then is the
  SDK permission callback resolved `allow`. `deny`, expiry and cancellation
  never start the tool and resolve the callback `deny`.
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

- Only a successful `result` or a stream `content_block_delta` text delta is
  emitted as `text-delta`. Duplicate partial UUIDs, subagent frames
  (`parent_tool_use_id != null`) and duplicate complete assistant text are
  ignored. A successful final result is emitted once if no streamed text
  existed, and never appended again when it merely repeats streamed text.
- If a successful result contradicts already streamed raw text, the mapper
  does not claim `completed`: it emits `turn-finished` with `outcome-unknown`.
- Error results emit `turn-finished` with `failed` (or `cancelled` when the
  Host explicitly cancelled that turn) and never copy raw error strings.
- All frames after a finished turn, including late deltas, duplicate results
  and late tool results, are ignored. A turn is one active writer; duplicate
  submit IDs reuse their original receipt/send, and changed payload with the
  same ID is refused.

### Cancellation, loss and quiescence

- `command.cancel` returns `accepted` and emits `cancel-observed`; neither is
  quiescence. Cancel resolves a still-pending approval as cancelled and asks
  the transport to interrupt. It does **not** synthesize a completed running
  tool: without an actual SDK tool result, process exit closes it as
  `outcome-unknown`.
- Quiescence is emitted only after the transport iterator ended **and** the
  injected transport's `exit` observation reported confirmed process exit,
  with no remaining active turn or pending tool. A transport exception text,
  an interrupt response or `Query.close()` alone is never treated as proof.
- Confirmed exit with no result emits `turn-finished` (`cancelled` only for an
  explicit cancellation, otherwise `outcome-unknown`) before `quiescent`.
  Unknown exit evidence never emits `quiescent`.
- If `transport.submit` rejects, delivery is ambiguous: the receipt is
  `outcome-unknown / acceptance-unknown`, no turn is published, buffered SDK
  frames are discarded, the command ID is never resent, and new commands are
  blocked as `unresolved-outcome`. If submit was accepted and the stream is
  later lost, completion becomes `outcome-unknown` and retries return the
  original receipt without another send. After confirmed exit, fresh work is
  `not-connected`.
- `release` is refused while a turn/tool is active or unresolved. Otherwise
  it requests close and returns `completed` only if quiescence is confirmed;
  close failure or unknown exit yields `outcome-unknown / completion-unknown`.

### Redaction limits

Known secrets explicitly supplied for redaction, common Bearer/API-key-shaped
values and key/value credential patterns are scrubbed before events leave the
adapter. Text deltas withhold a bounded tail so a marker split across SDK
chunks is not emitted in raw form. This is defence in depth, not a guarantee
for arbitrary unregistered secrets or every provider encoding; real
credentials are never used in fixtures or stored in receipts.

## Evidence boundary

Tests use `FakeClaudeTransport` only. They model duplicate/out-of-order frames,
allow/deny/expiry, cancellation at both phases, stream/send loss, late frames,
confirmed and unknown exit, exact/mismatched restore, malformed init and
split-delta redaction. Passing proves the prototype's state machine and
type-level compatibility with the locked declarations, not real SDK behavior.

Still unverified and outside this slice:

- real Claude SDK/CLI startup, authentication, initialization and actual
  structured frame variants for every covered path;
- whether production SDK settings route every executed tool through the
  permission callback, and whether tool execution can start before it;
- real interrupt timing, termination, process-tree/orphan cleanup and durable
  resume across OS process boundaries;
- a real DSH Host choosing this executor, persisting ownership/cursors,
  rendering structured events, suppressing its own native model loop, and
  preventing a second model call. No Host/UI/preset integration is included.

M2 remains incomplete until authorized isolated-environment evidence covers
real text, tool refusal/approval, cancellation quiescence, reconnect/restore
and zero leftover writer/process. Mock success is not that evidence.
