# Generated `lib/` CI contract

`@sophiadata-ai/dsh-claude` supports installation from its GitHub URL without an install-time build. The repository therefore commits the build output under `lib/` in addition to `src/`. A source-only change can pass typechecking and tests while Git installs still run the old compiled code.

## Pull requests: enforce source/build consistency

The cross-platform `CI` workflow runs `pnpm check` (typecheck, Vitest, and tsdown) on Ubuntu and Windows. Its Ubuntu leg additionally checks the post-build working tree for modified, deleted, **or untracked** `lib/` files when the PR/push changes an input under `src/`, `lib/`, `tsdown.config.ts`, `package.json`, or `pnpm-lock.yaml`.

A PR that changes TypeScript or build inputs must therefore regenerate and commit `lib/` before it can pass. Run:

```bash
pnpm install --frozen-lockfile
pnpm check
git add lib/
git commit -m "chore(build): synchronize generated lib"
```

Only the Ubuntu job enforces byte-for-byte build reproducibility. The Windows job still runs the full typecheck, tests, and build.

## Default branch: read-only drift check

The workflow in `.github/workflows/sync-generated-lib.yml` retains its historical filename but is named **Check generated lib drift**. It runs after a push to `master` and can also be started manually from the Actions tab. It:

1. Checks out the selected revision with read-only repository permissions.
2. Installs the locked dependencies on Node.js 22 / pnpm 11.28.5.
3. Runs `pnpm check` (typecheck, tests, and the canonical Linux build).
4. Compares generated runtime and declaration files under `lib/` with the committed tree. Any modified, deleted, or untracked non-map file fails the job with the changed paths and instructs the maintainer to rebuild and commit it in a normal reviewed PR. A clean build succeeds.
5. Never commits, pushes a repair branch, opens a pull request, writes to history, merges, or publishes. It needs only `contents: read`; repository settings that forbid Actions from creating pull requests do not affect it.

Source maps embed the checked-out source text. Git may normalize committed CRLF sources to LF on the Linux runner, so `*.map` files can differ in line endings even when emitted JavaScript and declarations are unchanged. The drift job does not gate on those diagnostic-map byte differences. Runtime bundles and declaration artifacts remain gated.

If the job reports drift, regenerate `lib/` from the matching source in a reviewed change and commit the rebuilt artifacts with it. To rerun the scan, push to `master` or use **Run workflow** for **Check generated lib drift**.

## Experimental `packages/dsh-native-cli`: generated client and installed smoke

The experimental subpackage `@sophiadata-ai/dsh-native-cli` owns its browser client build in `packages/dsh-native-cli/tsdown.config.ts`. The canonical entry is `src/panel-mount.js`; run:

```bash
pnpm install --dir packages/dsh-native-cli --frozen-lockfile --ignore-scripts
pnpm --dir packages/dsh-native-cli run client:build
```

Commit the resulting `packages/dsh-native-cli/lib/client.js` together with its source change. The build wraps the browser bundle for the DSH module loader, disables path-bearing bundler module labels with `inputOptions.experimental.attachDebugInfo: 'none'`, and emits LF. It does not regex-filter generated JavaScript, where comment-like lines can be template-literal data. `.gitattributes` stores that generated file with LF in Git and on Windows checkouts. The committed bundle therefore contains no checkout or pnpm store path and does not depend on checkout location or platform. `lib/index.mjs` is the separately committed Host bundle: `pnpm exec tsdown --config tsdown.host.config.ts` (or `pnpm run host:build`) regenerates it in the package directory. Every `native-cli` matrix job also builds both bundles into fresh runner-temp directories and compares each committed file byte-for-byte (`verify-generated-client.mjs`, `verify-generated-host.mjs`) before checking the package allowlist. Both artifacts require cloud rebuild and explicit commit after source changes.

The **CI** `native-cli` matrix on Ubuntu Node 22/24 and Windows Node 22 builds the client into a fresh empty directory under the runner temp path. `verify-generated-client.mjs` requires that directory to contain only the regular `client.js` and compares its raw bytes with `HEAD:packages/dsh-native-cli/lib/client.js` using `git show`. Git's line-ending conversion cannot make CRLF or a skipped/stale output compare equal, and a missing or extra generated file fails. A separate status check rejects modified, deleted, or untracked files under `packages/dsh-native-cli/lib/`; a failing `git status` is not ignored. On `master`, **Check generated lib drift** runs the same fresh-directory byte comparison in a read-only `native-client` job using the locked native package dependencies; it never repairs or pushes generated output.

The native CI matrix installs the committed `packages/dsh-native-cli/pnpm-lock.yaml` with `--frozen-lockfile` on every platform; it does not move, regenerate, or repair the repository lockfile. Only the separate Windows production-only adapter probe creates its own lockfile during a fresh dependency resolution in a runner-temp directory.

The subpackage's `files` allowlist ships `lib/`, `package.json`, and `THIRD_PARTY_NOTICES.md` only; its `README.md` is the root repository README, which is not copied into the native package. `pack:verify` uses `npm pack --dry-run --json --ignore-scripts --offline` with no tarball creation or publication. It requires exactly four normalized, deduplicated entries: `package.json`, `THIRD_PARTY_NOTICES.md`, `lib/index.mjs`, and `lib/client.js`. There is no broad `lib/` filename regex: `main` must be in that set, the complete `exports` key set and every target must equal the three-entry contract (extra exports fail), and both committed bundles must pass `node --check`. Before considering any decoded manifest field, `pack:verify` and the installed smoke use `parseManifestJson` to scan the raw JSON with an explicit stack and reject duplicate object keys, including escape-spelled keys that decode to the same property; scalar syntax is then validated by `JSON.parse`. Deep valid metadata does not depend on JavaScript recursion depth for this scan. The smoke copies that parser with its probe and applies it to the installed tarball's raw manifest before loading any package entry.

On Windows Node 22, the `native-cli` job then runs `pnpm run smoke:pack`. On Windows, the script invokes the active Node executable with npm's `npm-cli.js` entry and an argv array directly, without `cmd.exe` or shell quoting; POSIX keeps an argv-only `spawnSync('npm', args)` that resolves npm through `PATH`. The workflow sets Windows `TEMP` and `TMP` to a fresh runner-temp directory whose name contains a space, covering paths that the old shell command string could not pass reliably. The command creates a real tarball in that OS temp directory, installs it in a fresh consumer with `npm install --ignore-scripts`, and checks the installed Host exports plus loading the Client bundle through a minimal module-loader/React stub. The isolated install requires network access to resolve the declared runtime dependencies from the npm registry, while dependency lifecycle scripts stay disabled. It exercises the packed artifact outside the monorepo, not PTY binary loading or a real CLI session. The temporary consumer is removed after the check. The package stays `private: true`; these gates are delivery readiness only, not a production Desktop install or published release.

Before removing `private: true` for a separately authorized release, the minimum admission gates are: the generated client matches source on CI, the exact allowlist and both bundle syntax checks pass, and the isolated installed-tarball smoke passes on Windows. A future release decision also needs its own publication, license and Host acceptance review.

## Security boundary

Keep this workflow read-only. Never replace it with a write-capable `pull_request_target` or execute PR-provided package scripts with a write token. Compiled `lib/` is executable code and merits the same review as its TypeScript source; drift is reported for a normal PR rather than repaired automatically.
