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

## Security boundary

Keep this workflow read-only. Never replace it with a write-capable `pull_request_target` or execute PR-provided package scripts with a write token. Compiled `lib/` is executable code and merits the same review as its TypeScript source; drift is reported for a normal PR rather than repaired automatically.
