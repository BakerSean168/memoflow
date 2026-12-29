# Development

## First checkout

Use the Node.js and pnpm versions pinned by the repository. Run `pnpm install --frozen-lockfile` in each checkout and inspect [runtime ports](./runtime.md) before starting services.

For Windows development, packaging and verification, run Windows Node.js and pnpm through PowerShell in a Windows checkout at the same revision, including when launching from WSL. Keep dependencies and native build outputs separate across platforms.

Run explicitly named Nx targets rather than inventing root `dev:*` wrappers:

```bash
pnpm nx run api:serve
pnpm nx run web:serve
pnpm nx run desktop:serve-safe
```

`desktop:serve-safe` builds the pinned T3 runtime alongside the workspace dependencies and native Electron modules. Use `pnpm nx run desktop:serve` for subsequent starts while those outputs are current.

### T3 Code source

For browser access, explicitly enable pairing in Desktop on a trusted network. This also enables LAN access; it is off by default. Copy a fresh local browser code and confirm the loopback address in Web → AI. The code and its mobile counterpart share a single use. A different computer requires a trusted HTTPS endpoint; plain HTTP on the LAN is rejected. Chat runs in a separate T3 tab backed by that Desktop Profile, not a cloud service. Signing out of MemoFlow or forgetting the address does not revoke T3 access. Revoke the paired session in Desktop before sharing a browser.

MemoFlow pins the complete [T3 Code repository](https://github.com/pingdotgg/t3code) as a Git submodule. To populate it after cloning or to match the current MemoFlow revision after switching branches, run the following from the repository root.

```bash
git submodule update --init --recursive -- vendor/t3code
git submodule status -- vendor/t3code
```

The status line starts with a space when the checkout matches the recorded commit. A leading `-` means it is uninitialized and `+` means the checkout differs. Keep MemoFlow adapters outside the submodule. Its workspace and lockfile belong to upstream. Update the pin in a dedicated change and review the upstream diff before using a new revision.

Run `pnpm nx run desktop:t3-build` to build the pinned server and its host adapter. The target installs the upstream Node and pnpm versions under `dist/t3-tools`, uses the upstream frozen lockfile, and stages the current platform's runtime in `dist/t3`. Build on the target OS and architecture. The server runs outside the Electron archive.

For desktop builds, put workspace packages bundled by Vite in `apps/desktop/package.json` under `devDependencies`. Electron Builder ships the production dependency tree in both the developer and release apps. Declare workspace packages loaded from disk in `runtime-workspace-externals.json` and `dependencies`. Keep native loaders and optional platform bindings available on disk. Run the packaged smoke test against the resulting executable with `MEMOFLOW_PACKAGED_EXECUTABLE` set.

Run `pnpm nx run desktop:t3-smoke` to build and exercise that directory under the system temporary directory. Keep the temporary directory outside Git checkouts so T3 can create its scratch project. The test uses the upstream ACP v2 test agent, creates two disposable Profiles, and checks the conversation after restarting the first Profile. No provider login is required.

Desktop creates the T3 chat view when the chat pane first becomes visible. Unlocking a Profile with chat collapsed does not start a session for that pane. The first expansion may take longer; collapsing it again keeps the loaded view and draft. Settings and mobile pairing can still start the service independently.

Desktop exposes a device-local memory policy (`performance` / `balanced` / `memory-saver`, default `balanced`) through `desktop:performance:get`, `desktop:performance:update` and `desktop:performance:changed`, and Settings shows the policy, release delays, restore latency and applicable conditions under `Memory & performance`; writes that fail keep or restore the actual policy and report the failure in place. The policy is persisted in `desktop-performance.json` under the shell config directory and takes effect for new timers immediately, rescheduling running idle timers without closing pages at update time. `balanced` starts from 1 minute for departed Providers/Tools, 15 minutes for Chat and 15 minutes for tray sleep; `memory-saver` uses 30 seconds, 5 minutes and 5 minutes; `performance` disables idle release. Idle release is canceled by reactivation, skipped while loading or transiently occluded by a menu/popover, and requires a conservative page probe to find no draft, approval, busy or upload state. Releasing a T3 page keeps the T3 service and Profile runtime alive. In `memory-saver` only, the Profile-owned T3 service sleeps after 15 idle minutes (`performance` and `balanced` keep it resident as the off switch); the last check is conservative and logs its block reason, keeping the process for any connected client, remote access or pairing state, active terminal, run, approval, background task, MCP client/request or in-flight business call. Idle sleep stops only this Profile's child process without revoking persistent pairing auth or history; the next request waits for the stop and performs one shared start, reauthentication and session restore. When the hidden main window remains idle and the shell reports a clean business surface with safe T3 pages, the window renderer is released while scheduler, sync, MCP, notifications and running tasks stay alive; a transient sleep-guard rejection retries on shell state changes or a single spaced timer, re-validates window, identity, policy, visibility and edit state after the async check, and cancels stale work on restore, identity switch, lock, quit or switching to `performance`; tray, shortcut, notification click and second-instance wake recreate the window once, locking returns to the unlock gate, and explicit quit still tears everything down. Release diagnostics log skip reasons, timers and actual releases without page content. Memory diagnostics (`system:getMemoryUsage`) keep the original main-process fields and add an on-demand per-process breakdown by category with PIDs deduplicated and unattributed PIDs listed; no page content, command lines or credentials are returned.

Startup diagnostics are off by default. Launch with `MEMOFLOW_DESKTOP_DIAGNOSTICS=1` (or `--desktop-diagnostics`) to record staged timestamps and main-process memory samples (`electron-ready`, `profile-unlocked`, `database-ready`, `sync-ready`, `business-services-registered`, `first-screen-usable`, `feature-first-open`, `profile-exited`). Each record keeps JS heap, external memory, ArrayBuffer, RSS and the Electron Browser process working/private bytes as separate overlapping fields; never add them together. Set `MEMOFLOW_DESKTOP_DIAGNOSTICS_FILE` to append one JSON record per line, and remove the flag to return to the zero-overhead path. AI analytics and T3 business tools initialize on first use; their heavy module imports and IPC facades stay lazy, while accounts, database, sync, reminders, scheduling and necessary IPC stay eager. To roll back, revert the lazy-init change or PR; it stores no persistent migration and a profile reopened creates fresh resources after lock/switch.

The embedded T3 page uses Web mode. The MemoFlow preload exposes selected native actions on `window.memoFlowT3` to the current Profile's loopback main frame. Authentication stays in the main process. Client settings live under the persistent session partition. The connection catalog uses Electron safe storage when available and falls back to the existing browser store otherwise.

When updating the T3 pin, run `node --test tools/runtime/t3/t3-web-bridge.test.mjs` with the submodule populated. This checks the upstream call sites adapted at build time. The bridge adds no network listener. Mobile access still uses the paired WebView session and its revocation rules.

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

Follow the [agent workflow](../../AGENTS.md#verify-and-deliver) for local verification and PR delivery. See [Testing](testing.md) for focused commands. Ordinary feature development does not trigger a release.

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

`Dev` uses the normal development backend configuration and an isolated `.desktop-dev` root. T3 stores its Dev data separately in `../<checkout-name>-dev-t3/<profileId>/t3code` because a Git checkout disables scratch conversations. Existing in-repository T3 data stays in place and is not imported automatically. `Build` produces a local Windows application directory without publishing. Stop the source Dev server before building because both use the compiler output directories; the independently copied daily application can remain open. It uses electron-builder's filesystem dependency collector to avoid pnpm's expensive recursive workspace dependency listing; the temporary app manifest is derived from the existing runtime dependency verifier. Full dependency verification and real Electron startup with an isolated local Profile remain mandatory before promotion. Successful builds are copied to immutable sibling `memoflow-developer/versions` directories before updating `current.json`. Existing running applications and previous builds remain available; restart the daily application to select the new build. Failed builds leave the current pointer unchanged.

`Daily` connects to the existing production sync API and stores durable data, configuration, logs and disposable caches under the sibling `memoflow-developer/profile` directory. No credentials or existing installed profiles are copied. Log in through the application. Never run tests against this daily profile. `MEMOFLOW_DESKTOP_STORAGE_ROOT` selects an absolute persistent root; the explicit test-root override takes precedence. Each root retains separate config/data/state/cache owners. Launch the Developer executable through `desktop.ps1 Daily`: a direct launch without both an isolated storage root and an explicit API URL is refused before any Profile opens. This does not migrate files from any previous root. The local daily build disables automatic release updates through portable installation ownership and is updated only by an explicit local build.

After merging and validating a clean build of the current `origin/main`, `desktop.ps1 Nightly` checks publication eligibility in dry-run mode. `desktop.ps1 Nightly -Publish` explicitly triggers the existing Nightly publication workflow, preserving CI and cadence gates. Dirty builds cannot be promoted. The existing scheduled Nightly policy remains in place; local builds do not publish or change its schedule.
