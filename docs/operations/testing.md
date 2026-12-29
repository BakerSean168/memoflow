# Testing and checks

Choose the narrowest applicable command for the [completed batch](../../AGENTS.md#verify-and-deliver). These examples are alternatives.

```bash
# Directly relevant tests
pnpm exec vitest run <path/to/file.test.ts>

# When the change spans a project
pnpm nx run <project>:test

# Documentation or governance, as applicable
pnpm nx run memoflow:docs-check
pnpm nx run memoflow:governance-check
```

When applicable, use targeted tests instead of a whole-repository run:

- Database/Prisma: `pnpm nx run <project>:test:integration`; shared local test DB suites must not run concurrently.
- HTTP/API route: `pnpm nx run api:test:smoke`.
- Electron main/IPC: `pnpm nx run desktop:test:main` or `desktop:test:ipc`.
- Web journey: `pnpm nx run web:e2e` (canonical core flows); synchronization: `web:e2e:sync`.
- Storybook/browser component interactions: use the target declared by the component package.
- Coverage and performance: use the governed Nx targets only when the change requires them.

PR CI uses an affected manifest and a required aggregate `CI Check`; Main and scheduled workflows own broader verification. See [testing internals](../internals/testing/README.md), `.github/workflows/ci.yml` and `tools/test/system-v2/` for exact ownership. Do not duplicate job lists or test counts in this guide.

## Windows packaged memory regression

Run from the checkout root in PowerShell on an interactive Windows desktop. Use the pinned workspace dependencies, including the upstream ACP mock dependencies, and a matching installed package with its bundled T3 Node executable. Keep the display scale, power plan and foreground workload fixed. Disable host sleep for the run. PowerShell must be able to read CIM process and PerfProc counters.

```powershell
$env:MEMOFLOW_PACKAGED_EXECUTABLE = 'C:\path\to\MemoFlow.exe'
function Invoke-MemoryRun($mode, $length, $run) {
  $env:MEMOFLOW_LEAK_MODE = $mode
  $env:MEMOFLOW_LEAK_LONG = if ($length -eq 'long') { '1' } else { '0' }
  pnpm exec playwright test --config apps/desktop/playwright.config.ts windows-memory-leak --workers=1 --output "test-results/memory-$length-$mode-$run"
  if ($LASTEXITCODE) { throw "Memory regression failed ($mode, $length, $run)" }
}
Remove-Item Env:MEMOFLOW_LEAK_ROUNDS -ErrorAction SilentlyContinue
Invoke-MemoryRun idle short 1
Invoke-MemoryRun interaction short 1
Invoke-MemoryRun idle long 1
Invoke-MemoryRun interaction long 1
```

Each invocation creates two disposable password-protected local profiles with empty Goals and Tasks, isolated provider homes and a local ACP mock. No prompt is sent. The measured process starts fresh with AI collapsed. The idle control stays there. Interaction expands chat, visits native Providers and Tools, returns through Tasks to Goals, collapses chat, hides the window until real memory-saver hibernation, restores via the second-instance handler, locks, enters B and switches back to A. The short interaction run includes seven real five-minute tray waits. Long runs require at least 30 measured rounds and two hours each. Increase MEMOFLOW_LEAK_ROUNDS for overnight runs. Use a distinct run number for every repeat, since Playwright clears its output directory.

- Round zero warms each scenario. Compare matching phases after 3 s (short) or 15 s (long) of quiet. Idle adds 10 s or 5 min per sample. The JSONL records timestamps and collection cost. Record the same package, machine, policy, viewport and sampling settings for baseline and candidate. Use environment.json to check them.
- The sampler joins system:getMemoryUsage roles to PID and creation time. It sums complete private working sets and private commit separately per role. Main heap comes from Node and renderer heap is Chromium's estimate once per PID. Window, attached view, WebContents and listener counts belong to the host. Listeners cover process, app, IPC main, windows and WebContents. Check missing reasons in samples.jsonl and collection time against the interval. The IPC census, PowerShell and renderer evaluation add overhead. Recheck suspicious results with a longer interval before attributing them to the app.
- report.json and report.md give recovery median and maximum, first and last third medians, per-series noise and verdicts. SVGs show settled private MiB by phase. Noise is the range of the first three measured rounds. Memory alerts require a median rise of at least the larger of noise and 16 MiB plus positive full and trailing slopes. Handles, threads and active resources use the larger of noise and 8 with a positive slope. Window, view, WebContents and listener median growth above one fails. The exit census checks previously tracked process identities after 10 s.
- These floors are initial screening values. Repeat both controls and interactions at least three times on the same known-good build and record the per-role noise ranges, median deltas and maximum normal drift in the issue before calibrating floors. Check the candidate under the same conditions. For a failure, rerun the shortest reproducing scenario and file a separate issue with build, environment, phase, role, rounds, noise, delta, timing and sanitized chart. Share only reviewed aggregates. Keep raw heaps, commands, traces, profile files and user content local.
