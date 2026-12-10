# Development

## First checkout

MemoFlow's primary development host is native Windows, with repository at `D:\home\baker\projects\memoflow`. WSL checkouts are retained for existing work and are not the daily Windows source directory. GCP Dev has been retired. Use the Node/pnpm versions pinned by the repository, install dependencies with `pnpm install --frozen-lockfile`, and inspect [runtime ports](./runtime.md) before starting services.

Run explicitly named Nx targets rather than inventing root `dev:*` wrappers:

```bash
pnpm nx run api:serve
pnpm nx run web:serve
pnpm nx run desktop:serve-safe
```

Use `pnpm nx run desktop:serve` only when dependency builds and native Electron modules are ready.

## Agent and batch checks

Use Nx's non-interactive streaming output for finite checks:

```powershell
# Local checks: avoid cloud initialization/network waits; CI keeps its cloud setup.
$env:NX_NO_CLOUD = 'true'
pnpm nx run memoflow:docs-check --outputStyle=stream --parallel=2
pnpm nx run memoflow:governance-check --outputStyle=stream --parallel=2
pnpm nx run memoflow:governance-test --outputStyle=stream --parallel=2
```

`--outputStyle=stream` disables the Terminal UI and writes task logs to stdout/stderr without rewriting earlier output. It works on Windows, Linux and macOS. Do not combine it with `--tui=false`: the current Nx version treats `--tui` and `--outputStyle` as conflicting options. If output style cannot be passed to a nested invocation, set `NX_TUI=false` in that process's environment. `--tuiAutoExit=true` exits the UI immediately after completion but still starts the UI, so it is for interactive use.

For local Linux/macOS checks, use `NX_NO_CLOUD=true pnpm nx run <project>:<target> --outputStyle=stream`. This preserves local caching and avoids initializing the remote Cloud runner. The equivalent PowerShell setting above applies to the current process and its children; do not copy it into CI's environment.

These options control output, not task lifetime. `serve`, `watch` and browser UI targets stay running until stopped. If a finite check stalls before its first task, inspect project-graph/plugin initialization; disabling the TUI does not bypass that work. `NX_DAEMON=false` controls the background project-graph daemon separately and is not required just to disable the UI. See the [Nx CLI reference](https://nx.dev/reference/core-api/nx/documents/run).

## Fast Windows Desktop iteration

For immediate Windows feedback, run the native Windows Dev app from the same iteration branch as the agent's changes. The renderer reads workspace sources through Vite, so Vue/CSS edits use hot reload without a Release. Main-process or shared runtime-package changes may require rebuilding the changed package and restarting Dev. An installed nightly is an immutable build; restarting it does not load worktree edits.

Use a Windows working copy with its own Windows Node/pnpm dependencies and Electron native rebuilds. Do not share `node_modules` with WSL. A Windows checkout on `main` does not include uncommitted changes in an agent's separate WSL worktree: deliver those changes as reviewed commits and update the Windows checkout to that same branch/commit before calling it the latest Dev. Never reset or overwrite a dirty checkout to synchronize it.

From PowerShell in that Windows repository, using the pinned toolchain:

```powershell
pnpm install --frozen-lockfile
pnpm nx run desktop:serve-safe --parallel=2
```

After dependencies and native modules are ready, subsequent starts can use `pnpm nx run desktop:serve --parallel=2`. For a changed externalized shared package, run its explicit `pnpm nx run <project>:build --parallel=2` target before restarting. Configure API/sync endpoints from the selected [runtime environment](./runtime.md); a current renderer alone does not update its backend.

Dev uses `MemoFlow-Dev` storage (`%LOCALAPPDATA%\MemoFlow-Dev` for durable data and logs, `%APPDATA%\MemoFlow-Dev` for configuration). Its Profile persists across restarts. The installed app uses `MemoFlow`; keep the directories separate and never point concurrent processes at one profile database. Use isolated accounts and host-dev services for development verification.

Maintain one product line rather than permanent Dev/Release code branches: iterate and accept the source build, deliver changes through the existing Issue/PR checks, and release the accepted commit. Dev and installed releases differ by runtime/build identity, not by an independently maintained product implementation. This startup workflow does not publish a build or migrate an installed profile.

## Issue → PR

1. Read the Issue, relevant code and this repository's [AGENTS.md](../../AGENTS.md).
2. Implement one focused change. Iterate with the nearest test, then `pnpm check:changed` before pushing.
3. Open a PR with a short problem/fix explanation and actual test evidence; include before/after screenshots for visual changes.
4. Follow required PR checks and review comments. Resolve any reported conflicts and run affected checks.
5. Merge through GitHub once required checks pass. Main CI is a post-merge observation, not a requirement to delay independent work. Ordinary feature development does not trigger a Release.

GitHub Issues contain active plans, decisions and interruption checkpoints. No task-level Markdown plans in the repo. See [Testing](./testing.md) and [Release](./release.md) for their own boundaries. The actual required PR checks are defined by GitHub Actions and the [ruleset](../../.github/rulesets/main.json).

## Windows development, daily builds and Nightly

Use one long-lived `main` line; focused PR branches are temporary. Do not push directly to `main`. Pending uncommitted changes in WSL must be transferred explicitly; a Windows checkout does not see them automatically.

From native PowerShell at the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File tools/windows/desktop.ps1 Dev
powershell -ExecutionPolicy Bypass -File tools/windows/desktop.ps1 Build
powershell -ExecutionPolicy Bypass -File tools/windows/desktop.ps1 Daily
powershell -ExecutionPolicy Bypass -File tools/windows/desktop.ps1 Logs
```

`Dev` uses the normal development backend configuration and an isolated `.desktop-dev` root. `Build` produces a local Windows application directory without publishing. Stop the source Dev server before building because both use the compiler output directories; the independently copied daily application can remain open. It uses electron-builder's filesystem dependency collector to avoid pnpm's expensive recursive workspace dependency listing; the temporary app manifest is derived from the existing runtime dependency verifier. Full dependency verification and real Electron startup with an isolated local Profile remain mandatory before promotion. Successful builds are copied to immutable sibling `memoflow-developer/versions` directories before updating `current.json`. Existing running applications and previous builds remain available; restart the daily application to select the new build. Failed builds leave the current pointer unchanged.

`Daily` connects to the existing production sync API and stores durable data, configuration, logs and disposable caches under the sibling `memoflow-developer/profile` directory. No credentials or existing installed profiles are copied. Log in through the application. Never run tests against this daily profile. `MEMOFLOW_DESKTOP_STORAGE_ROOT` selects an absolute persistent root; the explicit test-root override takes precedence. Each root retains separate config/data/state/cache owners. The local daily build disables automatic release updates through portable installation ownership and is updated only by an explicit local build.

After merging and validating a clean build of the current `origin/main`, `desktop.ps1 Nightly` checks publication eligibility in dry-run mode. `desktop.ps1 Nightly -Publish` explicitly triggers the existing Nightly publication workflow, preserving CI and cadence gates. Dirty builds cannot be promoted. The existing scheduled Nightly policy remains in place; local builds do not publish or change its schedule.
