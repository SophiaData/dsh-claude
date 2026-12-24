# Real Claude transport — minimal live acceptance matrix

**Status: NOT RUN.** This is an acceptance checklist for a future real
`ClaudeTransport` implementation and an explicitly authorized isolated
environment. The current private slice has only a fake transport, fake shared
authority and manual timer. Passing package tests or CI does **not** satisfy
any row below, and no real SDK, CLI, model credential, child process or
process-tree experiment was run to write this document.

## Purpose and scope

The prototype already fixes the adapter-side state machine. The next evidence
needed is narrower and factual: what the real locked
`@anthropic-ai/claude-agent-sdk@0.3.247` / CLI actually emits and executes.
This matrix covers the single-process structured transport and its observed
process tree. It does not prove DSH Host ownership, durable leases, UI
rendering or absence of a second DSH model loop; those remain Host (M3) work.

Do not extend the fake state machine to pretend these rows are covered. A row
is either observed in the authorized environment, or it remains `NOT RUN` /
`UNKNOWN` / `BLOCKED`.

## Authorization and isolation gates

All gates must be satisfied before the first live row. Missing gate ⇒ stop
and report `BLOCKED`; do not substitute a fake or a production/default
profile.

| Gate | Required authorization or condition |
| --- | --- |
| G1 | Explicit user authorization naming the isolated OS/workspace, permission to launch the real SDK/CLI, make bounded test model requests, interrupt and force-terminate only the owned process tree, and inspect that tree. |
| G2 | Approved test credentials/account only, injected at runtime through the environment or an approved secret store. Never print, persist, commit, or place them in prompts, fixtures, events or reports. No production credential or default user profile. |
| G3 | Work only in a disposable isolated directory outside user data/projects; all files/tools are synthetic canaries owned by the test. Do not run against the user's real repository, Desktop profile or unrelated processes. |
| G4 | The test owns a dedicated process group/session and records its identity; cleanup targets only descendants of that owned group. No broad kill-by-name or killing unrelated children. |
| G5 | Evidence is sanitized before retention: only allowlisted metadata, redacted text fragments/hashes and exit observations. Raw transcripts/logs stay ephemeral under the approved isolated root and are never committed. |
| G6 | No Desktop install/enable/restart, package publication, PR merge or production change as part of live testing. Testing is not release authorization. |

Suggested bounded setup, only after G1–G6: minimal SDK options such as
`cwd` set to the disposable directory, `includePartialMessages: true`, an
explicit permission callback, restricted `tools` (empty or a small named
test set), a test model/budget, and an owned process handle with observable
exit status. These are public `Options` names in the locked declarations, not
proof of behavior. The declaration comments say `tools: []` disables built-in
tools and `allowedTools` auto-allows listed tools without prompting; treat
those combinations as a bypass risk to verify, never as a reason to assume the
permission callback ran.

## Evidence record required for every row

Record only the allowlisted fields below in an approved external/isolated
evidence location:

- row ID; test commit; OS/arch; SDK package version and CLI version surfaced
  by public metadata; sanitized executable identity if permitted;
- environment classification (not values), model/budget class, launch options
  as an allowlisted key list (no credentials, headers or secret values);
- UTC start/end, sanitized event sequence/hashes, callback count/order,
  canary-file or process observations, exit code/signal and owned tree state;
- result `PASS` / `FAIL` / `UNKNOWN` / `BLOCKED`, with the exact missing
  observation when not `PASS`.

Absence of evidence is `UNKNOWN`, never `PASS`. A passed row needs positive
observation for each listed criterion. Any sanitized artifact that would
contain a credential-shaped value is discarded and the row is failed for
evidence handling, not published.

## A. Launch, identity and restore

| ID | Action in authorized isolated environment | Positive evidence required for PASS |
| --- | --- | --- |
| A1 fresh init | Start one real query with `includePartialMessages`, test `cwd`, explicit permission callback and minimal tools. | First `system/init` reports that launch cwd; session id is non-empty; `session-ready` is emitted once with `resumed: false`; transport launch/ready/close are clean. |
| A2 per-turn cwd | In one fresh session, run a harmless foreground shell `cd` into an owned subdirectory, then trigger another turn. | Later init may report changed cwd with the same session id; adapter stays ready, emits no second `session-ready`, updates only `reportedWorkingDirectory`; launch cwd/sessionRef and permission root remain unchanged. |
| A3 resume after `cd` | End the first CLI process, resume by the persisted session id from the original launch cwd. | Launch mode is resume with the original ref; first resumed init returns that session id even if its reported cwd changed; no silent new session fallback. |
| A4 restore refusal | Resume with a mutated session id, wrong launch cwd, or weakened/changed permission policy; separately return a mismatched init id. | Mismatch is rejected with `resume-mismatch` / `init-mismatch` before `session-ready`; no fallback to another conversation; no pending process remains. |
| A5 malformed/early exit | Close or fail the real stream before a valid init, or return malformed init. | No `session-ready`; `start()` rejects promptly with the typed failure; forced cleanup was requested once and owned process is gone or explicitly unknown. |

## B. Permissions and tool coverage

Enumerate **every** tool actually enabled for the launch (built-ins configured
by `tools`, any MCP/dynamic tools, and tools reachable inside a subagent). A
denied attempt must be made for each. A tool that cannot be enumerated or
tested is `BLOCKED`, not silently treated as disabled.

| ID | Action | Positive evidence required for PASS |
| --- | --- | --- |
| P1 disabled policy | Request a tool that would create a synthetic canary under the isolated root. | Callback is denied before `tool-started`; the canary is absent/unchanged; no allow result reaches the SDK. If the SDK never yields a callback because tools are truly disabled, record zero tool execution and explicitly classify coverage as not-applicable for that launch, not as callback proof. |
| P2 listed tool denied | Enable one harmless synthetic tool/canary, request it, deny at the real `canUseTool` boundary. | Callback occurs before any side effect; exactly one deny reaches the SDK; canary absent/unchanged; `tool-started` never appears; negative completion is terminal. |
| P3 listed tool approved | Repeat with approval; optionally return duplicate/late callbacks or tool results. | Allow is returned only after one `approval-resolved` + one `tool-started`; canary changes only after allow; one completion; duplicates cannot start or complete a second execution. |
| P4 no silent auto-allow | Exercise every enabled tool under the strict callback configuration; include nested subagent tool calls and any permission auto rules relevant to the launch. | Every tool execution is preceded by the callback with matching tool name/id; zero side effect or canary change occurs before allow; no enabled tool is auto-allowed outside the tested policy. |
| P5 permission modes/options | Audit and test effective options: `permissionMode`, `allowedTools`, `disallowedTools`, `tools`, MCP permission settings. | No `bypassPermissions`/auto-allow/allowlist combination bypasses the callback; if a required combination cannot be made fail-closed, the row fails and live acceptance stops. |
| P6 callback abort/expiry | Cancel while approval is pending; also let the callback's abort signal fire; compare with a deliberate denial/expiry. | Pending real callback settles deny once; no tool side effect; late approval cannot revive it; cancellation observation is not treated as quiescence. |

## C. Text, results and redaction

| ID | Action | Positive evidence required for PASS |
| --- | --- | --- |
| T1 real stream boundaries | Capture real `stream_event` frames for one answer. | Text is emitted once from deltas strictly inside `message_start`…`message_stop`; complete `assistant` repeats and duplicate frames do not duplicate text. |
| T2 prose + tool + final | Ask for a short pre-tool sentence, one approved synthetic tool whose result stays private, then a distinct final answer. | Pre-tool prose and final answer are both emitted; `result.result` reconciles only the last text-bearing assistant message; turn completes; tool input/result content is absent from events/receipts. |
| T3 real duplicate/late frames | Observe the SDK's complete assistant/user/result frames after streaming; inject only protocol-valid duplicates where authorized. | Duplicate partial UUIDs, repeated complete assistant text and late frames never append or complete twice; result is emitted once. |
| T4 error/divergence | Trigger an authorized test-side API/turn error where possible; separately feed a protocol-anomalous/out-of-bound frame in an isolated wrapper test. | Error result does not leak raw error strings and finishes `failed`, or `outcome-unknown` if stream/redaction anomaly was latched; contradiction never claims `completed`. |
| T5 sanitized redaction | Use only synthetic credential-shaped canaries supplied through the approved test input/configured redaction path; never a real secret. | Canaries/Bearer/API-key-shaped strings and configured synthetic values do not appear in events, receipts, logs or retained evidence, including split deltas; residual unknown encodings are reported as limits. |

## D. Cancellation, termination, exit and process tree

| ID | Action | Positive evidence required for PASS |
| --- | --- | --- |
| D1 cancel pending approval | Approve nothing yet; cancel a turn awaiting the real permission callback. | Cancel is accepted once; pending callback denies/cancels; callback/decision after cancel cannot allow; no tool side effect; interrupt is issued at most once. |
| D2 cancel running tool | Cancel after a harmless synthetic tool has started; observe real tool result/interrupt behavior. | No fabricated completion; an actual result may complete/fail truthfully, otherwise exit closes it as `outcome-unknown`; turn outcome is cancelled/unknown as applicable; no quiescent before exit. |
| D3 interrupt success is not exit | Observe a successful `Query.interrupt()` response while the process stays alive past the grace. | No `quiescent` from the interrupt receipt; grace expiry escalates to forced termination of the owned tree; only confirmed exit can yield quiescent. |
| D4 interrupt reject/hang/non-quiescence | In an authorized fault-injection wrapper around the real process, reject/hang interrupt or ignore a result while the process remains alive. | Same single-flight escalation requests `terminate()` once; owned process tree exits; no second interrupt/terminate; eventual confirmed exit only then produces quiescent. |
| D5 owned process tree cleanup | Run the real CLI with a synthetic harmless child/sleeper under its owned group; cancel/escalate or terminate. | The root and all owned descendant processes exit (check directed descendants and group, not unrelated processes); no orphan holding resources; exit evidence is recorded. No third-party process is touched. |
| D6 hanging/rejecting cleanup promises | In an authorized transport wrapper, let terminate/close reject or remain pending while the real process independently reports confirmed exit; repeat with explicit unknown observation. | Lifecycle settlement follows the exit observation without waiting on those promises; confirmed exit may quiesce once; unknown exit never emits quiescent and `waitForQuiescence` rejects `quiescence-unknown`; no unhandled rejection. |
| D7 unknown exit forces teardown | In an authorized wrapper, report explicit unknown exit while the real owned process is still alive, both pre-ready and after ready. | `terminate()`/close are requested once; pre-ready `start()` rejects promptly; public late `terminate()` returns `cleanup-unknown` without a duplicate request; no quiescent; owned process tree is gone or remains explicitly unknown. |
| D8 init failure cleanup | Trigger real fresh/resume init mismatch or early reader end with an alive owned process; wrap terminate/close so their promises hang and exit is not yet known. | `start()` rejects within bounded time after requesting cleanup once; background observation still absorbs rejections; once process exit is real, owned tree is gone; no adapter is returned on failure. |
| D9 normal release exit | Complete a turn, then release with real close. | Close request is issued; confirmed exit plus no pending turn/tool/submit yields one `quiescent`; release returns completed only then; owned tree has no leftovers. |

## E. Recovery and fencing boundaries

| ID | Scope | Acceptance rule |
| --- | --- | --- |
| E1 lost send/stream | Real transport wrapper around the real process, authorized fault injection. | Send rejection/unknown with exit-first settles `outcome-unknown` before quiescent; no prompt auto-replay; same command ID returns stored receipt only; actual process is cleaned up. |
| E2 cross-process restore | New real CLI process resumed from persisted session id after confirmed prior exit. | New generation/resume succeeds only with exact binding; prior process no longer exists; this proves transport resume, not durable Host lease. |
| E3 durable generation lease | DSH Host / upstream persistence across windows and restarts. | **Upstream/out of scope here.** The synchronous `ClaudeWriteAuthority` port is not proof; require Host-owned durable persistence and enforcement before claiming old windows/processes are fenced. |
| E4 Host suppresses second loop | DSH Host preset/session controller integration. | **Upstream/out of scope here.** Requires public Host runtime-provider/session-ownership APIs and live proof that no native DSH model loop or second model request occurs. |

## Exit criteria

- Rows A1–A5, B1–B6, C1–C5 and D1–D9 are required for live Claude transport
  acceptance. Every required row needs sanitized positive evidence; a single
  `FAIL`, `UNKNOWN`, `BLOCKED` or `NOT RUN` means live acceptance is not
  granted and no real-runtime completion may be claimed.
- The matrix may be revised only from actual SDK declarations or authorized
  observations. Do not narrow a row to fit a limitation without an explicit
  user/reviewer decision.
- After live runs, an independent reviewer should inspect the actual
  implementation diff and the sanitized evidence against this matrix before
  promoting claims. Live acceptance here still does not claim Host M3.
- Current state for every row: **NOT RUN — live execution requires the
  explicit G1–G6 authorization above.**
