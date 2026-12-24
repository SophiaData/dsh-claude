# DSH session runtime provider — v1 proposal (not installable)

**Status: private engineering proposal, not a feature of DSH or of
`@sophiadata-ai/dsh-native-cli`.** This package has no DSH manifest, no preset
registration, no production export, no client UI and no CLI adapter. Nothing
in the repository imports it at runtime. It is deliberately a separate branch
and package so the experimental PTY preview in PR #23 is not presented as a
structured session runtime.

The package tests whether a future Host integration could be built around a
clear, transport-validatable contract instead of terminal scraping or a second
private state machine. The only executable provider here is an in-memory test
double. Passing its suite proves the protocol fixture's own transitions and
that the conformance checker detects selected broken implementations. It does
**not** prove that any real CLI emits these events, that DSH delegates a
session, or that a Desktop installation works.

## What is being proposed

A public DSH Host surface would select a runtime by the session's preset and
delegate a **whole session generation**, not an individual model request, to a
registered provider:

1. The Host freezes the preset's provider choice when a session is created.
   The normal DSH agent loop is not started for that session. A global
   `AgentFactory` replacement is explicitly not this proposal.
2. The provider returns a `RuntimeDoor` bound to one session and one immutable
   generation. The Host uses that door for `submit`, `decideApproval`, `cancel`,
   `release` and `observe(afterCursor)`.
3. The provider owns the real runtime, its model context, tool execution,
   authentication lookup and process lifetime. DSH owns navigation, normal
   Conversation rendering, approval decisions/audit and the durable binding.
   DSH caches the provider's structured event projection by session cursor; it
   never concatenates a second transcript into model context.
4. The first proposed preset identity is
   `proposal-runtime-claude-v1`, deliberately distinct from the generic
   `claude` SDK bridge preset and from `native-cli-*` terminal previews. **It is
   not registered anywhere.** Claude is the suggested first reference adapter
   because its public structured SDK is a better candidate than parsing a PTY;
   whether its public TUI can attach to the same structured session must be
   verified by a real adapter before claiming a terminal-view result.

The interface in [`src/contract.ts`](src/contract.ts) is a proposed shape, not
an accepted DSH API. The Host change that would be required is described in
[Required upstream Host work](#required-upstream-host-work).

## Wire and operation contract

`src/contract.ts` is the single source of truth. It uses Zod 4 strict objects;
`protocol/v1/*.schema.json` are generated from the same definitions as JSON
Schema 2020-12 for another process to validate independently. Unknown fields,
wrong literal versions and malformed identifiers are rejected. v1 consumers
must not silently accept an additive field without a version/schema decision.
String bounds use regex quantifiers with Unicode semantics because Zod's
numeric `.min()`/`.max()` count UTF-16 code units while JSON Schema
`minLength`/`maxLength` count Unicode code points. The tests compile the
committed documents with Ajv 8.20 (draft 2020-12) and compare it against Zod
for every variant, whitespace-only prompts, extra/missing fields, and non-BMP
string boundaries. That is a checked corpus, not a formal equivalence proof.

Top-level documents:

| File | Meaning |
| --- | --- |
| [`capabilities.schema.json`](protocol/v1/capabilities.schema.json) | Provider identity, the one proposed preset ID, required cancel/resume features, optional tool approval support and prompt-size limit. |
| [`open-request.schema.json`](protocol/v1/open-request.schema.json) | Host creates a fresh session with a stable `openId`, its real `sessionId`, working directory and permission policy. |
| [`resume-request.schema.json`](protocol/v1/resume-request.schema.json) | Host presents the opaque recovery reference and the last generation for compare-and-set resume. Directory and permission policy must match. |
| [`binding.schema.json`](protocol/v1/binding.schema.json) | Issued session binding: provider, preset, generation, recovery reference, directory/policy, minimum retained cursor (0 = full replay) and head cursor. |
| [`command.schema.json`](protocol/v1/command.schema.json) | Strict discriminated commands: `command.submit`, `command.approval-decide`, `command.cancel`, `command.release`. |
| [`receipt.schema.json`](protocol/v1/receipt.schema.json) | `accepted`, `completed`, `rejected` with a closed code set, or `outcome-unknown` with a reason. Every receipt has a command-scoped exclusive `cursor`. |
| [`event.schema.json`](protocol/v1/event.schema.json) | Session-scoped events with contiguous `seq`: turn start/final text/tool start/completion/approval request/resolution/cancel observation/turn finish/explicit quiescence. |

### Operation sequence

- `provider.getCapabilities()` is an explicit handshake. v1 requires
  `features.cancel: true` and `features.resume: true`; a provider without
  either is not v1 conformant. `features.toolApproval` must be truthful.
- `provider.open(request)` issues a binding for generation 1. `openId` is a
  stable request identity, not a lease: retrying the same ID and payload after
  a lost reply returns the original binding (same binding ID, resume reference,
  generation and issuance cursor) without incrementing generation or issuing
  fresh authority, even if that session has since advanced or been released.
  Reusing the ID for different content is rejected `open-id-reused`. A
  different `openId` for an already-created session is rejected
  `session-exists` rather than stealing the live owner.
- `provider.resume(request)` is a compare-and-set on `expectedGeneration` plus
  exact `resumeRef`, working directory and permission policy. Only one holder
  of an old generation wins; later or concurrent resumes using that old
  generation fail with `stale-generation`, without incrementing the counter.
  `resume-mismatch` is refused before consuming a generation.
- Each door has its own `binding`; commands carry `sessionId` and `generation`.
  A door cannot act on another session. A retired or superseded door's writes
  are rejected; its `observe` stays read-only and cannot revive authority.
- `submit` is idempotent by `commandId` and exact payload. A duplicate returns
  the original receipt. Reusing a `commandId` for changed content is rejected
  `command-id-reused` with no effect. The same rule applies to approval
  decisions, cancellation and release. A rejected command's original receipt
  is still the answer for that same ID; use a new command ID to try a new
  operation.
- Approval decisions are decided by the Host via `decideApproval`; a caller
  never executes a tool or supplies its result. `approval.requested` binds
  `approvalId`, `turnId`, `toolCallId`, tool name and generation. An
  `approval-decide` command must name that actual `turnId`, not just its
  generation. A valid approval ID paired with the wrong turn is rejected
  `approval-not-found` without changing the pending request. Only the pending
  request under the current generation can be decided. Duplicate decisions do
  not repeat `approval.resolved`.
- `cancel` returns `accepted` (or a definite `rejected` such as
  `no-active-turn`). Acceptance is **not** quiescence. Only
  `session.quiescent` with `seq > receipt.cursor` proves no active turn/tool
  under that generation. A cancellation observed while an approval is pending
  resolves it `cancelled`; no tool starts. A cancellation of a running tool
  produces a negative terminal outcome, never `completed`.
- `release` returns `completed` only when the runtime has no active turn or
  pending work and has revoked that generation's write authority. If work is
  active, it returns `rejected` / `not-quiescent` and changes nothing. Replaying
  the same completed release receipt is read-only; a new command ID through
  the retired door is `stale-generation`. `observe` after release is still
  read-only history, not permission to write.

### Cursors, turns and outcomes

- `seq` starts at 1 per session and is contiguous. It never restarts on
  resume; events from an older generation keep the generation that emitted
  them. `observe(afterCursor)` yields only `seq > afterCursor` in ascending
  order and then remains open for live events. It has no implicit end marker.
  Calling `observe` with a cursor greater than the session's head at that
  moment throws **synchronously** with code `cursor-after-head`; a bounded
  history below its floor throws `cursor-too-old` instead of skipping events.
- A `RuntimeBinding.headCursor` is a snapshot at issuance. Event acquisition
  itself returns `RuntimeCommandReceipt.cursor`, the exclusive starting point
  for observing the effects of that command. Do not recompute a live cursor
  from a stale binding; use the latest received `seq`/receipt cursor.
- `minCursor: 0` in this v1 proposal means the complete session history is
  retained. A provider with bounded history must reject an `afterCursor` below
  its floor with `cursor-too-old` rather than silently skip events. Bounded
  replay policy is not otherwise standardized in this first slice.
- A fresh binding has one active turn at most in its generation. Submits while
  an active turn exists are rejected `turn-active`; idempotent retries of the
  already accepted submit still return the original receipt. No second turn
  may start from inventory/observer churn.
- `text.delta` chunks concatenate to `text.completed.text` for a completed
  plain-text turn. A completed turn ends with `session.quiescent` after
  `turn.finished`. For a denied approval, `approval.resolved` says `denied`,
  a negative `tool.completed` (`denied`) ends the request and **no**
  `tool.started` may be emitted. Expired approvals follow the same no-start
  rule. The test fixture also emits a terminal negative `tool.completed` for
  cancellation/expiry so the requested call is not left dangling.
- `outcome-unknown` is different from `rejected`. It records that the provider
  cannot prove whether acceptance or completion occurred. A retry with the
  same command ID returns the same unknown outcome; it must not execute again.
  The memory fixture additionally blocks fresh commands with
  `unresolved-outcome` until out-of-band recovery. This v1 slice defines no
  automatic reconciliation command, so it never assumes the work did not
  happen. A real provider needs a Host-approved reconciliation design before
  it can unlock such a session.

### Permissions, data and recovery

- `permissionPolicy: { toolPolicy: 'disabled' }` means no tool execution and
  no approval/tool-start events. `toolPolicy: 'approval-required'` carries a
  non-empty allowlist of tool names; the runtime may only execute those tools
  after a matching Host decision. Before creating a tool scenario or pending
  approval, a provider must fail closed when the tool is disabled or not on
  the allowlist. It may reject the submit with `permission-denied`, or accept
  it and finish without requesting approval, starting a tool or reporting
  that tool completed; it must never ask the Host to authorize a tool that
  policy forbids. The memory fixture rejects such a submit with
  `permission-denied` before creating a turn or any event. This policy is
  enforced by the test double, not by DSH, because the package is not wired in.
- `resumeRef` is an opaque lookup reference owned by the provider, not a
  password, bearer token, API key or copied authentication header. The
  provider resolves authentication in its own boundary. Do not embed secrets
  in commands, bindings, events, `summary` strings or conformance reports.
  Tool arguments/results are not carried by this v1 slice; `summary` is a
  bounded display string and must be redacted by the producer where needed.
- The CLIs' own session state owns model context and resume state. DSH stores
  the structured projection keyed by sequence and the current valid binding /
  approval audit. Replacing a transcript or importing chat text is not resume.
  If identity or the previous generation cannot be proven, the Host must not
  silently continue with a DSH native loop or a second runtime.

## Black-box conformance and the memory fixture

`runRuntimeConformance(provider, options)` in
[`src/conformance.ts`](src/conformance.ts) exercises only public methods. It
reports a named pass/fail/skip entry for each scenario and `passed` is true only
when none failed. **A skipped check is not validated coverage.** A real adapter
must supply deterministic prompts for held/cancel and approval scenarios;
without them those checks are skipped rather than inferred from a plain-text
turn. `approvalToolName` must be the allowlisted tool whose approval the
`prompts.approval` input triggers.

Current checks:

1. capability handshake, one proposal preset and required cancel/resume claims;
2. fresh open identity, simulated lost open reply recovered by the same
   `openId` with the original binding, changed-payload reuse refused,
   duplicate-open conflict and synchronous ahead-of-head cursor refusal;
3. one plain turn: strict event shapes, contiguous seq, one start/complete/
   finish, delta concatenation, quiescence and no tools under `disabled`;
4. duplicate submit returns the same receipt, changed payload is refused, no
   second turn starts;
5. a dropped reply after provider acceptance can be retried with the original
   `commandId` without executing twice;
6. a held turn rejects overlap and premature release; cancel is accepted,
   `cancel.observed`/cancelled finish/quiescent follow; no new turn starts;
7. a pending tool approval under `approval-required`: wrong generation and a
   wrong `turnId` with the valid approval ID are both refused, valid `deny` +
   retry produces one resolution, zero `tool.started`, negative tool
   completion, one quiescent event;
8. disabled policy and allowlist-miss policy both fail closed on the tool
   prompt with no `approval.requested`, no `approval.resolved`, no
   `tool.started`, no completed tool and no active turn; either a typed
   `permission-denied` rejection or an accepted safe completion is allowed,
   because a real provider may only learn the tool request during the turn.
   The rejection branch also requires the receipt cursor to equal the fresh
   head, a new `release` command to return `completed` at that same cursor,
   and `observe(cursor + 1)` to reject `cursor-after-head`; a syntactically
   valid rejection cannot conceal an active turn, pending approval or events;
9. complete -> release -> stale old-door commands rejected -> CAS resume ->
   old concurrent resume and old-door writes rejected -> event sequence and
   read-only history continue into the new generation -> release revokes it.

`MemoryRuntimeFixture` in
[`src/memory-fixture.ts`](src/memory-fixture.ts) is **only a test double**.
It uses `node:crypto` UUIDs and in-memory maps, never DSH, subprocesses,
`node-pty` or a real CLI. Its extra test controls are not part of
`RuntimeProvider`. Unit cases also cover allowed-tool execution and duplicate
approved decisions, cancellation while awaiting approval, cancellation of an
already running tool, approval expiry with failed turn outcome, rejected
command-ID replay, release refusal while active, active-turn resume with
`outcome-unknown` and old-door fencing, ambiguous submit `outcome-unknown`
blocking new commands, open reply replay after progress/release/resume without
new authority, permission refusal for both disabled and unlisted tools without
a turn/approval/tool event, wrong-turn approval refusal, ahead-of-head cursor
refusal, and wrong-session/wrong-kind/malformed frames.

The tests also substitute deliberately broken wrappers around the fixture to
prove the conformance runner fails when a reply is retried under a new ID or
when observation drops the first event, or when a provider asks for tool
approval despite `disabled` policy. Another broken provider really submits a
turn under `disabled`, but returns a forged `rejected / permission-denied`
receipt to the caller; the conformance runner must fail it when probing the
hidden turn with release and the cursor. The JSON Schema files are checked for
regeneration from the same Zod definitions in CI and compared with the
independent Ajv validator as described above; Ajv is a root dev dependency
used only by tests and is not part of the proposal's runtime or a DSH bundle.
The proposal-boundary test confirms the package is `private: true`, has no `dsh`
manifest or `exports`, is not a root dependency and is not referenced by the
root manifest or `cordis.patch.yml`.

CI runs these checks in the separate `runtime-proposal` job, on Ubuntu Node 22
after installing the locked root graph. It typechecks with the root TypeScript,
runs the package-root Vitest config, regenerates schema documents into
`$RUNNER_TEMP`, and diffs them against the committed files. No Host/Desktop,
real CLI turn, real SDK execution, process cleanup or model credentials are
exercised by this job. No npm publication, bundle installation or merge is
authorized by it.

## Internal Claude adapter prototype (M2 slice; not integrated)

The package now also contains an unexported `src/claude/` slice:
`port.ts` defines an injected `ClaudeTransport`/session reference and internal
structured commands/events; `mapper.ts` is a pure SDK-frame mapper and
permission gate; `adapter.ts` coordinates ownership, approvals, cancel,
unknown delivery/completion and quiescent evidence over that fake-able port.
It is not a `RuntimeProvider` or a Host API. There is no preset, UI, runtime
export, SDK runtime import, CLI binary lookup or subprocess; type-only
compatibility is checked against the locked
`@anthropic-ai/claude-agent-sdk@0.3.247`. CI drives only a fake transport.

This is an internal prototype, not live Claude evidence. Actual SDK frame
variants, whether all tool executions actually traverse the permission
callback, interrupt timing, process cleanup and durable resume remain
unverified. The prototype requires an explicit generation and an injected
Host write-authority port (not a durable DSH lease), fails closed after
cancellation or revocation, escalates failed/expired interrupt to forced
termination, and keeps independent cleanup available for unresolved outcomes.
Restore mismatch closes/refuses rather than silently falling back to a
different conversation. See [the M2 slice boundaries](docs/claude-adapter-slice.md)
for the exact invariants, redaction limits and remaining live-evidence work.
[The live acceptance matrix](docs/claude-live-acceptance-matrix.md) defines the
authorization gates and per-row evidence a future real transport must obtain;
every live row is `NOT RUN` in this prototype.

## Required upstream Host work

These names are a proposal, not found public APIs in the locked
`dsh-agent@0.2.1-rc.5` declarations:

1. **Preset-scoped `AgentRuntimeRegistry`** resolved after a preset is frozen;
   ordinary sessions keep DSH's loop without globally replacing `AgentFactory`.
   The session controller chooses a runtime provider for create/resume before
   any native model loop starts.
2. **Session controller adapter** for `submit/decide/cancel/release`, structured
   approval UI routing, durable event cursors and runtime-owned process
   cleanup. Do not create an already-running DSH Agent and then replace its
   loop.
3. **Durable binding**: provider ID, protocol version, generation, recovery
   reference, working directory, permission policy and approval request IDs.
   On restore, prove the binding valid or refuse it; never fall back silently
   to a different execution owner. One active writer per generation; old
   windows/retries are fenced.
4. **Native structured adapter**, starting only with one reference CLI
   (Claude via its public structured SDK/CLI protocol, not PTY parsing). Map
   its messages, permission requests, cancellation, idle confirmation, resume
   and cleanup without inventing missing facts. If it cannot confirm
   quiescence, say so and retain ownership uncertainty. A native CLI's own TUI
   attaching to the very same structured session is a separate capability to
   establish before claiming a real TUI view of this runtime.

Until those upstream changes are available and verified, this package must not
be wired into a preset, treated as a production provider, or used as evidence
that the original “native CLI owns the DSH session” requirement is complete.
The next implementation milestone after this contract is an upstream Host
adapter PR plus the remaining real I/O Claude transport/process ownership,
isolated authorized live evidence for text, an approval refusal,
cancel/quiescence, resume/fencing and no duplicate model loop.
