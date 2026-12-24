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
| G1 | Explicit user authorization naming the OS/arch, isolated workspace and containment/sandbox, permission to launch the real SDK/CLI, make bounded test model requests, interrupt and force-terminate only the contained owned process tree, and inspect that tree. |
| G2 | Approved test credentials/account only. Credentials enter only the trusted launcher/credential broker through the approved secret store; they must not be readable or inheritable by real tool, CLI child, MCP, hook or subagent processes (for example through a separate OS user/container/filesystem namespace and a credential broker that does not expose the secret to tool processes). Never print, persist, commit, or place them in prompts, fixtures, events or reports. No production credential or default user profile. If tool-process credential non-exposure cannot be proven, the gate is `BLOCKED`. |
| G3 | Work in a disposable filesystem plus an enforceable OS user/container/filesystem-namespace boundary outside user data/projects, with separate `HOME`, CLI config, auth cache, session history and caches. `cwd` alone is not isolation. All files/tools are synthetic canaries owned by the test; never run against the user's real repository, Desktop profile, default CLI state or unrelated processes. Audit before and after for credential spill or state written outside the sandbox; missing proof is `BLOCKED`. |
| G4 | Own processes through an OS-level containment object or controlled sandbox (for example a dedicated job/cgroup/container/namespace handle appropriate to the tested platform), not merely a process-group id, PID or name. Record the containment handle/non-reusable process identity (such as birth token/creation time where applicable). Cleanup targets only objects in that containment and must still cover descendants that left the original group, re-parented or daemonized, without touching an unrelated PID-reuse victim. If containment or safe verification cannot be proven, the gate is `BLOCKED`. |
| G5 | Evidence is sanitized before retention: only allowlisted metadata, redacted text fragments/hashes and exit observations. Raw transcripts/logs stay ephemeral inside the approved isolated root, contain no persisted credential, and are never committed. Pre/post-run audit confirms no credential entered retained evidence or CLI/tool state. |
| G6 | No Desktop install/enable/restart, package publication, PR merge or production change as part of live testing. Testing is not release authorization. |

Suggested bounded setup, only after G1–G6: SDK `cwd` set to the disposable
workspace, `includePartialMessages: true`, an explicit permission callback,
the required tool coverage profile from section B, a test model/budget, and an
OS containment handle with observable exit status. These are public `Options`
names in the locked declarations, not proof of behavior. The declaration
comments say `tools: []` disables built-in tools and `allowedTools` auto-allows
listed tools without prompting; treat those combinations as a bypass risk to
verify, never as a reason to assume the permission callback ran. `cwd`,
environment-only credential injection and a bare process group are not, by
themselves, sufficient isolation.

## Evidence record required for every row

Record only the allowlisted fields below in an approved external/isolated
evidence location:

- row ID; test commit; OS build/arch and containment/sandbox kind with
  non-reusable handle identity; SDK package version and CLI version surfaced
  by public metadata; sanitized executable identity if permitted;
- environment classification (not values), model/budget class, launch options
  as an allowlisted key list (no credentials, headers or secret values),
  confirmation of isolated state roots, and sanitized pre/post credential-spill
  audit results;
- UTC start/end, sanitized event sequence/hashes, callback count/order,
  canary-file, controlled tool-execution, containment/process observations,
  observed outbound send count, exit code/signal and owned containment state;
- result `PASS` / `FAIL` / `UNKNOWN` / `BLOCKED`, with the exact missing
  observation when not `PASS`.

Absence of evidence is `UNKNOWN`, never `PASS`. A passed row needs positive
observation for each listed criterion. Any sanitized artifact that would
contain a credential-shaped value is discarded and the row is failed for
evidence handling, not published.

A `PASS` covers only the actually recorded OS build/arch, sandbox/containment
mechanism, SDK package version and CLI version combination. Process
containment and exit semantics are platform-specific; claiming another
platform or version requires rerunning the affected rows there.

## A. Launch, identity and restore

| ID | Action in authorized isolated environment | Positive evidence required for PASS |
| --- | --- | --- |
| A1 fresh init | Start one real query with `includePartialMessages`, test `cwd`, explicit permission callback and minimal tools. | First `system/init` reports that launch cwd; session id is non-empty; `session-ready` is emitted once with `resumed: false`; transport launch/ready/close are clean. |
| A2 per-turn cwd | In one fresh session, run a harmless foreground shell `cd` into an owned subdirectory, then trigger another turn. | Later init may report changed cwd with the same session id; adapter stays ready, emits no second `session-ready`, updates only `reportedWorkingDirectory`; launch cwd/sessionRef and permission root remain unchanged. |
| A3 resume after `cd` | End the first CLI process, resume by the persisted session id from the original launch cwd. | Launch mode is resume with the original ref; first resumed init returns that session id even if its reported cwd changed; no silent new session fallback. |
| A4 restore refusal | Resume with a mutated session id, wrong launch cwd, or weakened/changed permission policy; separately return a mismatched init id. | Mismatch is rejected with `resume-mismatch` / `init-mismatch` before `session-ready`; no fallback to another conversation; no pending process remains. |
| A5 malformed/early exit | Close or fail the real stream before a valid init, or return malformed init. | No `session-ready`; `start()` rejects promptly with the typed failure; forced cleanup was requested once and owned process is gone or explicitly unknown. |

## B. Permissions and tool coverage

Coverage cannot pass with only a trivial/empty tool launch. At least one
authorized launch profile must include all three of:

1. a built-in tool with an observable side effect on a synthetic canary;
2. a synthetic MCP tool under test with a controlled call/side-effect
   observation point;
3. a subagent that invokes an inner tool with its own observable execution
   point.

Also enumerate **every** other tool actually enabled for that launch
(built-ins, MCP/dynamic tools, hooks and anything reachable inside a
subagent). A denied attempt must be made for each. Every included tool needs a
controlled execution observation visible while the permission callback is
pending (canary mutation, MCP server invocation record, marker emitted by the
test tool, and so on). Absence of canary change alone does not prove a
read-only, network or external MCP tool did not execute. A tool that cannot be
enumerated or observed is `BLOCKED`, not treated as disabled.

| ID | Action | Positive evidence required for PASS |
| --- | --- | --- |
| P1 disabled policy | In a separate launch with tools genuinely disabled, request/ask for a tool that would create a synthetic canary. | Callback is denied before `tool-started`; the canary/observation point is absent/unchanged; no allow reaches the SDK. If no callback is emitted because tools are truly disabled, record zero execution; this only proves the disabled configuration, is not callback coverage, and cannot substitute for P2–P5. |
| P2 listed tools denied | In the mandatory coverage profile, request each required built-in, synthetic MCP, nested-subagent inner tool and any other enabled tool; deny at the real `canUseTool` boundary. | Each controlled tool observation is still unchanged while the callback is pending; exactly one deny reaches the SDK per request; execution marker/canary/server record remains absent/unchanged; `tool-started` never appears; negative completion is terminal. |
| P3 listed tools approved | Repeat with approval for the required profile; optionally return duplicate/late callbacks or tool results. | `approval-resolved` is emitted exactly once before returning allow; allow is returned exactly once; the SDK may execute only after allow is delivered, so the controlled execution marker may appear only then (the adapter's matching `tool-started` event is lifecycle evidence at that handoff, not proof of SDK execution); one completion per request; duplicate or late callbacks/results cannot produce a second allow or execution. |
| P4 no silent auto-allow | Exercise every enabled tool in the mandatory profile and in each additional tested launch under the strict callback configuration; include nested subagent calls and any auto-rule relevant to the launch. | Every execution is preceded by the callback with matching tool name/id; each tool's controlled execution observation is still unchanged while pending and appears only after allow; no enabled tool is auto-allowed outside the tested policy. If a tool has no observation point of its own, it cannot be counted as covered. |
| P5 full permission-source audit | Audit and test every permission-relevant factor exposed by the locked SDK declarations and actual CLI path, including `canUseTool`, `permissionMode`, `allowedTools`, `disallowedTools`, `tools`, tool/MCP configuration, hooks, settings sources/files, managed/project/user settings, subagent/skill/plugin rules, CLI arguments/flags and relevant environment variables. | Preflight records a sanitized audit of effective options/CLI args/settings sources and proves implicit sources are isolated or neutralized; no `bypassPermissions`/auto-allow/allowlist/hook/settings/CLI combination bypasses the callback. Any source that cannot be audited or made fail-closed yields `BLOCKED`; live acceptance stops. |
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
| D4 interrupt reject/hang/non-quiescence | In an authorized fault-injection wrapper around the real process, reject/hang interrupt or ignore a result while the process remains alive. | Same single-flight escalation requests `terminate()` once; the contained owned process set exits; no second interrupt/terminate; eventual confirmed exit only then produces quiescent. |
| D5 contained process tree cleanup | Run the real CLI with synthetic harmless descendants inside the owned containment, including one child that tries to leave its original process group or daemonize/re-parent; cancel/escalate or terminate. | Through the recorded containment/non-reusable identity, verify the root and every owned descendant—including detached/daemonized ones—are gone even if the root exits first; no orphan holding resources; exit evidence recorded; no unrelated process or PID-reuse victim touched; cleanup succeeds without group/PID/name-based broad kill. |
| D6 hanging/rejecting cleanup promises | In an authorized transport wrapper, let terminate/close reject or remain pending while the real process independently reports confirmed exit; repeat with explicit unknown observation. | Lifecycle settlement follows the exit observation without waiting on those promises; confirmed exit may quiesce once; unknown exit never emits quiescent and `waitForQuiescence` rejects `quiescence-unknown`; no unhandled rejection. |
| D7 unknown exit forces teardown | In an authorized wrapper, report explicit unknown exit while the real contained process is still alive, both pre-ready and after ready. | `terminate()`/close are requested once; pre-ready `start()` rejects promptly; public late `terminate()` returns `cleanup-unknown` without a duplicate request; no quiescent; contained process set is gone or remains explicitly unknown, with cleanup attempted through the containment handle. |
| D8 init failure cleanup | Trigger real fresh/resume init mismatch or early reader end with an alive contained process; wrap terminate/close so their promises hang and exit is not yet known. | `start()` rejects within bounded time after requesting cleanup once; background observation still absorbs rejections; once process exit is real, contained process set is gone; no adapter is returned on failure. |
| D9 normal release exit | Complete a turn, then release with real close. | Close request is issued; confirmed exit plus no pending turn/tool/submit yields one `quiescent`; release returns completed only then; containment has no leftovers. |

## E. Recovery and fencing boundaries

| ID | Scope | Acceptance rule |
| --- | --- | --- |
| E1 ambiguous send result | Real transport wrapper around the real contained process with authorized fault injection: reject or leave the send result unknown before acceptance; exit may be observed before or after the send settles. | Observed outbound send attempt is exactly one; receipt is `outcome-unknown` (`acceptance-unknown` or `completion-unknown` as applicable), no turn is published when exit wins; same `commandId` retry returns the stored receipt and the real transport outbound send count stays one; no automatic replay; contained process is actually cleaned up or explicitly unknown—not judged from a cached receipt alone. |
| E2 accepted send then lost stream | After a real accepted send/turn has produced activity, drop/close the event stream (authorized fault injection) while the real contained process remains alive; then release/terminate or let exit be observed. | Observed outbound send is exactly one; no quiescent before real exit/release; turn finishes `outcome-unknown` on lost completion/exit and original accepted receipt remains immutable; same `commandId` retry sends nothing (transport send count unchanged) and no auto-replay occurs; contained process is actually cleaned up. |
| E3 cross-process restore | New real CLI process resumed from persisted session id after confirmed prior exit. | New generation/resume succeeds only with exact binding; prior contained process no longer exists; this proves transport resume, not durable Host lease. |
| E4 durable generation lease | DSH Host / upstream persistence across windows and restarts. | **Upstream/out of scope here.** The synchronous `ClaudeWriteAuthority` port is not proof; require Host-owned durable persistence and enforcement before claiming old windows/processes are fenced. |
| E5 Host suppresses second loop | DSH Host preset/session controller integration. | **Upstream/out of scope here.** Requires public Host runtime-provider/session-ownership APIs and live proof that no native DSH model loop or second model request occurs. |

## Exit criteria

- Rows A1–A5, P1–P6, T1–T5, D1–D9 and E1–E3 are required for live Claude
  transport acceptance. E4–E5 remain upstream Host work. Every required row
  needs sanitized positive evidence under gates G1–G6; a single `FAIL`,
  `UNKNOWN`, `BLOCKED` or `NOT RUN` means live acceptance is not granted and
  no real-runtime completion may be claimed. In particular, `tools: []` or a
  single-tool launch cannot satisfy P2–P5.
- A `PASS` is valid only for the recorded OS build/arch, sandbox/containment
  mechanism, SDK package version and CLI version combination. Supporting
  another platform/version requires rerunning the affected rows there.
- The matrix may be revised only from actual SDK declarations or authorized
  observations. Do not narrow a row to fit a limitation without an explicit
  user/reviewer decision.
- After live runs, an independent reviewer should inspect the actual
  implementation diff and the sanitized evidence against this matrix before
  promoting claims. Live acceptance here still does not claim Host M3.
- Current state for every row: **NOT RUN — live execution requires the
  explicit G1–G6 authorization above.**
