# `apps/mobile` (React Native) deprecation and retirement criteria

Status: **deprecated, paused** (issue #1686, decision ⑤).

The React Native client in `apps/mobile` is a paused surface: it is not the active
mobile product, receives no new features and no verification resources (see
[AGENTS.md](../../../AGENTS.md)). The Capacitor shell in `apps/mobile-capacitor` is the
replacement target.

## Rules while deprecated

- Do not delete `apps/mobile` in this issue or any unrelated change.
- Do not invest verification resources in it; it is intentionally excluded from the
  active test/lane budgets (see the workspace dependency hygiene ignore list and the
  paused-mobile note in AGENTS.md).
- Keep its existing Nx registration untouched unless a change is strictly required to
  keep the repo green.

## Retirement criteria

`apps/mobile` may only be archived/removed when **all** of the following are true:

1. The Capacitor app has passed **M1 real-device acceptance** (installable Android APK on
   a physical device, core flows usable, acceptance recorded on the tracking issue).
2. The user (owner: BakerSean) explicitly confirms the retirement on the issue or in a
   follow-up decision comment.
3. No open branch/worktree depends on `apps/mobile` sources or its Nx targets.
4. The removal PR deletes the directory, its Nx project, its ignore-list entries and any
   workspace package references in one focused change.

Until those criteria are met, `apps/mobile` stays in the tree marked deprecated; the
Capacitor app is the only surface to build and verify.
