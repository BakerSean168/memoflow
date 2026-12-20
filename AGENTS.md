# MemoFlow — Agent instructions

This file is the single source of repository-wide agent instructions.
Client integrations should reference it instead of duplicating rules.

## Understand the codebase

- Read relevant code, tests and configuration first. Consult [the docs](docs/README.md) for decisions and operational context. Correct outdated guidance relevant to your change.
- Use CodeGraph for symbols and call chains and Nx for affected projects when available.
- Respect module ownership and keep cross-surface contracts, API/IPC transport and persistence consistent.
- Prefer the simplest implementation that meets the requirements. Avoid speculative abstractions and unnecessary compatibility layers.

## Development workflow

- Keep requirements, decisions, acceptance criteria and handoffs in GitHub Issues. Record implementation in commits and verification evidence in PRs and CI.
- Use focused, temporary PR branches targeting `main`. Never force-push or push directly to `main`.
- Independent tasks may proceed in parallel. Merge when required checks pass and GitHub rules and mergeability allow it.
- For complex handoffs or interruptions, leave a short Issue checkpoint covering the branch, commit, verification, blockers and next action.
- Preserve existing user changes and unrelated work.

## Build and verify

- Use the repository-pinned Node.js and pnpm versions and explicit Nx targets (`pnpm nx run <project>:<target>`).
- Keep platform-specific dependencies and native builds isolated.
- Run the smallest relevant tests while iterating. Add a failing regression test before fixing a logic or protocol bug. Provide before/after evidence for visual changes.
- Verify affected surfaces and shared contracts. Run specialized tests when a change crosses their boundaries.
- Before pushing code changes, run `pnpm check:changed`. Leave broad suites to CI unless specifically needed.
- For documentation or governance changes, run `pnpm nx run memoflow:docs-check` and `pnpm nx run memoflow:governance-check` before pushing.
- Use isolated services, databases and disposable test profiles. Never use production data, live credentials or persistent user profiles for testing.

## Documentation

- Update the canonical page when possible. Add permanent documentation only for cross-component decisions, operational procedures or non-obvious constraints.
- Keep task plans, temporary reports, reviews and scratch logs out of the repository.
- Encode enforceable engineering rules in tooling and configuration.

## References

- [Development](docs/operations/development.md)
- [Testing](docs/operations/testing.md)
- [Project skills](tools/agent-skills/)
