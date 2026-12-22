# Changelog

All notable changes to this fork are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This repository is the SophiaData fork of
[Norman-else/dsh-claude](https://github.com/Norman-else/dsh-claude), published
as `@sophiadata-ai/dsh-claude` and built for the DSH `0.2.1-rc.5` package line.

## [Unreleased]

### Added

- Native CLI package readiness: the `private: true` experimental
  `@sophiadata-ai/dsh-native-cli` package declares an explicit `files` allowlist
  (`lib/` and `THIRD_PARTY_NOTICES.md`; `package.json` is always packed) and a
  read-only `pack:verify` script using offline `npm pack --dry-run --json`
  manifest checks plus `node --check` on the committed Host/Client bundles.
  The `native-cli` CI matrix runs it on Ubuntu Node 22/24 and Windows Node 22.
- The native Client bundle is now generated from `src/panel-mount.js` by the
  package-owned tsdown configuration with path-independent output. CI rejects
  generated-lib drift on all three native matrix legs, and `Check generated lib
  drift` verifies it on `master`. Package preflight accepts only the exact four
  runtime files, and a Windows CI smoke installs the real tarball into a fresh
  consumer and checks that the installed Host and Client modules load. The
  package remains private and unpublished.

## [0.3.3] - 2026-12-19

### Fixed

- Managed Claude subprocesses now set `CLAUDE_CODE_ENTRYPOINT=sdk-cli` and
  omit `CLAUDE_AGENT_SDK_VERSION`, keeping their outbound `user-agent` aligned
  with a native `claude -p` launch.

## [0.3.1] - 2026-12-14

### Fixed

- Model picker flicker: the model and reasoning-level lists now render as one
  portaled menu card whose panes swap on click, without hover-opened submenus.

## [0.3.0] - 2026-12-14

### Removed

- Jira integration: the ticket routes (`/plugins/dsh-claude/jira`), the Jira
  service, the Settings connection card, the hero ticket picker and its
  multi-ticket kickoff, and the ticket-seeded draft, branch name, and
  assignment. Repository, branch, and worktree preparation are unaffected.

### Fixed

- The composer's model selector offers reasoning-effort levels again. The
  plugin takes the Host's model seat, so shadowing it also dropped the Host's
  Effort row on every Session, not only Claude ones. The selector keeps the
  Host's shape: the popover names Model and Reasoning effort with their current
  values and drills into each list, the level row appears only for a model that
  declares levels, and the trigger names the model with its level. A level pick
  writes the Session's current model with that level; an omitted level still
  follows the route's default.

### Added

- The level list carries the Default row for a route that declares no default,
  so a pick can return to letting the endpoint decide instead of only moving up.

### Changed

- The catalog resolves exact reasoning metadata for the Session's selection
  alone, not for every listed model: a long catalog across many routes spent the
  route's budget on metadata the menu never needed.

## [0.2.5] - 2026-11-17

### Added

- Claude model selection is scoped to the Session preset. A dedicated Claude
  picker follows the preset/provider rule, reads provider catalogs in parallel
  under independent time limits, starts each reload empty, and restores the
  previous selection when a model write is refused.
- Teammate roster cards and the teammate tab show each subagent's run duration,
  tool count, last tool, and settlement summary, with the failure reason when
  settlement did not complete.

### Fixed

- `pnpm release` creates the GitHub release notes through `--notes-file`, so a
  multi-line commit list no longer breaks `gh release create` on Windows.

## [0.2.4] - 2026-11-13

### Fixed

- Escape in a Claude settings text field restores the committed value and no
  longer saves the cancelled draft on the blur that follows.
- A slash-bearing model id is not folded to `default` while the boot lineup
  probe is still in flight, so a gateway model the CLI is about to list is not
  replaced on cold start. After the probe settles, unlisted slash ids fold again.

## [0.2.3] - 2026-11-04

### Fixed

- A gateway model id is no longer folded into a name the CLI rejects: only
  `claude-` ids are folded, so `codex/gpt-6.1-sol` and similar ids stay as the
  CLI spelled them instead of collapsing to `codex/gpt`.
- A subagent step's payload is no longer stored in the parent projection:
  mirrored rows carry no `detail`, and rows with a `parentToolUseId` are
  bounded to 512 characters.
- A projection snapshot that could not be built is reported once per session
  instead of being swallowed by `.catch(() => undefined)`.

## [0.2.2] - 2026-11-03

### Changed

- The build output under `lib/` is committed, and the package builds from
  `prepublishOnly` instead of `prepack`. A git install
  (`dsh plugin add https://github.com/SophiaData/dsh-claude`) therefore runs no
  build script, so the plugin manager installs it without asking to allow
  build scripts.

## [0.2.1] - 2026-11-03

First standard SemVer release. Supersedes the `0.2.0-sophiadata.N` prereleases
with the same content, so `^0.2.1`-style ranges and `latest` resolve normally.
Install with `dsh plugin add @sophiadata-ai/dsh-claude`.

## [0.2.0-sophiadata.1] - 2026-11-03

### Fixed

- A provider-prefixed model the CLI lineup actually lists is dispatched as
  chosen again. The foreign-model guard treated every `/`-carrying id as
  foreign and backed it off to the preset default, so on a gateway-backed CLI
  (Magpie: `auto/…`, `cursor/…`, `giikin/…`) picking any of those models
  silently ran the default model instead. Only an id the lineup does not cover
  *and* that carries a `/` is foreign now.

## [0.2.0-sophiadata.0] - 2026-11-02

First release of the fork, adapted to the DSH `0.2.1-rc.5` package line.

### Added

- The `@sophiadata-ai/dsh-claude` publish line: the bundle patch's declared
  preset, the preset route, the client ModuleLoader id, and update probing all
  name the new package.
- Windows Claude Code discovery. `claude.exe` is resolved beside PATH entries
  and in `~/.local/bin`, and that directory is appended to the tool PATH that a
  Start-Menu launch omits, so `dsh-claude doctor` and Claude sessions work with
  no `executablePath` configured.
- A guard that keeps a model from another DSH provider
  (`dsh-fe/deepseek-v4-flash`, `magpie/…`) out of the Claude CLI: the request
  header backs it off to `default`, turn dispatch guards a session that already
  persisted one, and the ask side query sends no `--model` for it. Model ids
  the lineup does not cover but that carry no provider prefix still pass
  through, since they may be CLI spellings from a newer release.

### Changed

- DSH peers and the development graph moved to the `0.2.1-rc.5` line;
  `@deepseek-ai/dsh-invariants` stays on `0.2.0-rc.2`, the only published
  version.
- Upgrade detection still recognizes managed preset content written under the
  legacy `@norman-else/dsh-claude` name.
- README, INSTALL, and the adaptation note describe the fork, the correct
  legacy package names for older Hosts, and the state that was actually
  verified.

### Fixed

- The host job kinds this plugin contributes (`subagent`, `claude`) are merged
  back into `JobKindMap`; Host 0.2.1 ships only `bash` as a built-in.
- Sessions no longer fail a turn with `[claude-code:unrecognized_model]` and an
  unknown side-effect outcome when they carry another provider's model id.
