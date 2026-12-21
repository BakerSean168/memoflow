#!/usr/bin/env node
/**
 * Incremental auto-fix lane (slice C of #1752).
 *
 * Oxlint `--fix` is the primary engine: it repairs every changed, lintable file
 * in one fast OXC pass. ESLint then applies `--fix` only to the residual files
 * whose owner rules Oxlint cannot cover (Vue SFCs, Storybook, product-time AST,
 * application-test seams, patterns JSON), selected by the shared `isResidual`
 * predicate. There is exactly one judge: this module reuses `planFileLint` /
 * `planFiles` / `detectFallback` from slices A/B instead of re-deriving scope,
 * so the fix lane and the check lanes never drift.
 *
 * After applying fixes the same file-level plan is re-checked through
 * `runFileLint` (slice A). Oxlint/ESLint `--fix` leave unfixable diagnostics in
 * place; the re-check turns those into a non-zero exit code instead of a silent
 * green, which is what issue #1752 slice C requires for ESLint-only errors.
 *
 * A per-file fix list cannot prove a structural change, so untracked files,
 * deletions, renames and config/boundary-source edits fall back to the
 * authoritative full fix (`runFullFix`: Oxlint `--fix --all`, then the
 * pre-existing ESLint `lint --all --fix` that `lint:fix:all` retains verbatim
 * as the rollback entry). An empty change set is a no-op: there is nothing to
 * fix and running the full fix would rewrite files outside the (empty) scope.
 *
 * This is a local developer convenience. It does not narrow the CI `Lint` gate,
 * which keeps running the full hybrid check; `check:changed` and CI stay the
 * merge authority.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { planFileLint, runFileLint } from './lint-files.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '..', '..');

const oxlintBin = () =>
  process.env.QUALITY_OXLINT_BIN ??
  path.join(
    workspaceRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint',
  );
const eslintBin = () =>
  process.env.QUALITY_ESLINT_BIN ??
  path.join(workspaceRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
const nxBin = () => path.join(workspaceRoot, 'node_modules', 'nx', 'dist', 'bin', 'nx.js');

/**
 * Decide how to act on the slice A/B fallback verdict. Structural reasons force
 * the full fix; a purely empty set is a no-op; anything else is the narrow
 * per-file fix. This reuses `detectFallback` output instead of a new detector.
 */
export function fixFallbackAction(fallback = {}) {
  const reasons = fallback.reasons ?? [];
  const structural = reasons.filter((reason) => reason.kind !== 'empty');
  if (structural.length) return { action: 'full', reasons };
  if (reasons.length) return { action: 'noop', reasons };
  return { action: 'narrow', reasons: [] };
}

function spawnFix(label, executable, args, { cwd } = {}) {
  const started = Date.now();
  const result = spawnSync(executable, args, {
    cwd,
    stdio: 'inherit',
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  });
  const status = result.error ? 1 : (result.status ?? 1);
  console.log(`[${label}] exit=${status} timeMs=${Date.now() - started}`);
  return { status, error: result.error };
}

/**
 * Authoritative full fix used for structural change sets and by `--all`.
 * Oxlint runs first across every project, then the pre-existing ESLint
 * `lint --all --fix` gate for the rules Oxlint cannot fix. `execute` is
 * injectable so the routing can be tested without launching Nx.
 */
export async function runFullFix({ execute = spawnFix } = {}) {
  let code = 0;
  const ox = execute(
    'Oxlint --fix (full)',
    process.execPath,
    [
      nxBin(),
      'run-many',
      '-t',
      'lint-oxc',
      '--all',
      '--parallel=3',
      '--outputStyle=static',
      '--fix',
    ],
    { cwd: workspaceRoot },
  );
  if (ox.status !== 0) code = ox.status ?? 1;
  const es = execute(
    'ESLint --fix (full)',
    process.execPath,
    [nxBin(), 'run-many', '-t', 'lint', '--all', '--parallel=5', '--outputStyle=static', '--fix'],
    { cwd: workspaceRoot },
  );
  if (es.status !== 0) code = es.status ?? 1;
  return code;
}

/**
 * Run the incremental fix lane. Returns the process exit code (0 = clean).
 * `plan`, `execute`, `verify` and `fallback` are injectable for tests.
 */
export async function runFixLint({
  root = process.cwd(),
  mode = 'changed',
  base = 'origin/main',
  head = 'HEAD',
  files,
  plan,
  execute = spawnFix,
  verify = (resolved) => runFileLint({ root: resolved.root, plan: resolved }),
  fallback = runFullFix,
} = {}) {
  root = path.resolve(root);
  const resolved = plan ?? planFileLint({ root, mode, base, head, files });
  const decision = fixFallbackAction(resolved.fallback);

  if (decision.action === 'full') {
    const kinds = decision.reasons.map((reason) => reason.kind).join(', ');
    console.log(`[lint-fix] structural change set (${kinds}); running full fix fallback`);
    return fallback({ plan: resolved });
  }
  if (decision.action === 'noop' || resolved.targets.length === 0) {
    console.log('lint-fix: no lintable changed files to fix');
    return 0;
  }

  let code = 0;
  if (resolved.oxlintTargets.length) {
    const ox = execute('Oxlint --fix', oxlintBin(), ['--fix', ...resolved.oxlintTargets], {
      cwd: root,
    });
    if (ox.status !== 0) code = ox.status ?? 1;
  }
  if (resolved.eslintTargets.length) {
    const es = execute(
      'ESLint --fix residual',
      process.execPath,
      [eslintBin(), '--fix', ...resolved.eslintTargets],
      { cwd: root },
    );
    if (es.status !== 0) code = es.status ?? 1;
  }
  // Re-check the same plan: `--fix` leaves unfixable errors behind, and those
  // must fail the lane with a non-zero exit code rather than pass silently.
  const check = await verify(resolved);
  if (check !== 0) code = check;
  return code;
}

async function main() {
  const argv = process.argv.slice(2);
  let base = 'origin/main';
  let head = 'HEAD';
  let root = process.cwd();
  let mode = 'changed';
  let all = false;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') base = argv[++i];
    else if (arg === '--head') head = argv[++i];
    else if (arg === '--root') root = argv[++i];
    else if (arg === '--files') mode = 'files';
    else if (arg === '--all') all = true;
    else if (arg.startsWith('--')) throw new Error(`unknown argument ${arg}`);
    else files.push(arg);
  }
  if (all) {
    process.exitCode = await runFullFix();
    return;
  }
  process.exitCode = await runFixLint({
    root: path.resolve(root),
    mode: mode === 'files' ? 'files' : 'changed',
    base,
    head,
    files,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
