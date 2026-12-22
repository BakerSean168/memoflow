# MemoFlow

Use this file as the shared agent workflow. Link to it from client instructions.

## Implement

- Read the relevant code, tests and [docs](docs/README.md). Preserve unrelated changes.
- Work on a focused branch from `main`. Independent tasks can proceed in parallel. Never force-push or push directly to `main`.
- Keep shared contracts, API, desktop IPC and storage consistent. Add compatibility code and tests only for supported scenarios the change affects.
- Use pinned Node.js and pnpm versions. Isolate platform dependencies, native builds, test services, databases and profiles. Never test with production data, live credentials or persistent user profiles.

## Verify and deliver

- Finish the related changes, then run the smallest set of [checks](docs/operations/testing.md) that demonstrates the result once per batch. For bug fixes, cover the failure case. For visual changes, show before and after.
- Push and open a PR against `main` with the evidence. Leave affected-project checks to PR CI and broad suites to main and scheduled CI. Rerun locally only what a failure or a specific acceptance criterion requires.
- Merge when required checks and GitHub rules allow. Start the next task without waiting for main CI. Follow up on failures when reported.
- Keep decisions and handoffs in the Issue. Update canonical docs when behavior changes. Keep temporary plans and logs out of the repository.
