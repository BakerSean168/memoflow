# MemoFlow — Agent instructions

This is the only repository-wide instruction file. `CLAUDE.md` imports it; other integrations must refer here rather than copy rules. User instructions take precedence over defaults below.

## What to trust

Read the relevant code, tests and configuration first; use `docs/` for decisions the code cannot explain. If docs disagree with code, fix the docs. Use CodeGraph for symbols/call chains and Nx tools for affected projects when available.

MemoFlow is a Vue/Web + Electron/Desktop + Express/Mastra monorepo. Business ownership is in real modules (Goal, Task, Schedule, Notification, Knowledge, etc.). Cross-surface contracts, API/IPC transport and persistence boundaries must remain consistent. Do not invent a reference business module or a second governance runtime.

## Work safely

- GitHub Issues own requirements, implementation decisions, acceptance and handoffs. Git commits record the implementation; PRs and CI record delivery evidence. Do not add task plans, reviews or scratch logs to `docs/`.
- Keep PRs focused; do not force-push or push directly to `main`.
- PRs may merge when their required checks pass, subject to GitHub rules and merge conflicts. Do not require every agent to wait for another PR or for post-merge Main CI before starting an independent task.
- For a complex handoff or interruption, leave a short checkpoint on the Issue: branch, commit, tests, blocker and next action. Do not duplicate it in a repository document.
- Prefer the simplest fix that preserves current behavior and required contracts. No speculative compatibility shims or architecture for imaginary features.

## Develop and verify

- Primary daily development runs natively on Windows at `D:\home\baker\projects\memoflow`, using Windows Node/pnpm and Electron native modules. See the Windows entrypoints in [Development](docs/operations/development.md). When an agent runs in WSL, invoke Windows PowerShell for Node/pnpm commands; never run Linux pnpm against the Windows `node_modules`. Keep WSL dependencies separate; preserve pending WSL work until explicitly transferred. Maintain one long-lived `main` line and use temporary PR branches for delivery.

- Use `pnpm` and explicit Nx targets: `pnpm nx run <project>:<target> --outputStyle=stream`. For agent/batch checks, use `--outputStyle=stream` (also on `affected`/`run-many`) so logs are append-only and the TUI cannot wait after completion; do not combine it with `--tui`. `serve`/`watch` targets remain long-running by design. For local agent checks, set `NX_NO_CLOUD=true` in the command environment to avoid waiting on Nx Cloud initialization; leave CI cloud configuration intact. Web/API/Desktop start commands: [Development](docs/operations/development.md).
- Iterate with the nearest relevant test (`pnpm exec vitest run <file>` or a package Nx target). Add a focused failing regression test for a logic or protocol bug; provide before/after evidence for visual-only changes.
- Local WSL is a shared workstation: do not fan out independent Vitest or Nx processes. Keep local Vitest at at most two workers (one for heavy/integration checks), Nx parallelism at two, and run only one heavyweight check at a time across worktrees. For local heavy checks use the shared nonblocking lock `flock -n "$XDG_RUNTIME_DIR/memoflow-heavy.lock" <command>`; if another check owns the lock, do not start a competing check. When memory or I/O pressure is high, defer heavy verification rather than repeatedly retrying. CI retains its own concurrency policy.
- Desktop and Web are the active product/verification surfaces; do not introduce mobile-specific tests or spend local verification resources on the paused mobile client. Shared domain/transport tests remain required.
- Before pushing, run `pnpm check:changed` for code changes; for documentation or governance changes run `pnpm nx run memoflow:docs-check` and `pnpm nx run memoflow:governance-check`. CI owns broad suites, including the separate `memoflow:governance-test` tool tests; when editing tooling locally, run its nearest relevant test. Don't run repo-wide lint/test/typecheck locally by default.
- Run specialized integration, browser, Desktop or container tests only when the change crosses their boundary. Test owners and commands: [Testing](docs/operations/testing.md).
- Never operate on live credentials, production data or persistent user profiles for development. Isolate test databases and dev services.

## Documentation

- [Docs index](docs/README.md) routes to [internals](docs/internals/README.md) (architecture/decisions), [operations](docs/operations/README.md) (development/release), and [product contracts](docs/internals/product/README.md).
- Add a permanent document only for a cross-component decision, an operational procedure or a surprising constraint absent from code/tests. Prefer editing the existing canonical page.
- Do not maintain file catalogs, dated implementation reports, task plans, duplicated prompts or commented-out legacy workflows in the repository. Historical detail is in Git/Issues/PRs.
- Engineering rules executable by lint, Nx or governance checks belong in code/config; documentation explains why when necessary. Relevant [standards](docs/internals/standards/README.md) and [ADRs](docs/internals/decisions/README.md) are read on demand.

## Client integrations

`CLAUDE.md` is `@AGENTS.md`; `.github/copilot-instructions.md` contains only Copilot-specific guidance. Reusable project skills live in `tools/agent-skills/`; consult them only when applicable.
