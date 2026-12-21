#!/usr/bin/env node
/**
 * File-level fast feedback for changed files (used by `check:focus`).
 *
 * Oxlint-first: every changed, lintable file goes through the fast OXC engine.
 * ESLint then re-checks only the residual files Oxlint cannot cover (Vue
 * templates, Storybook stories, product-time AST, application-test seams and
 * patterns JSON). Both engines are mandatory: an ESLint-only error still fails
 * the run with a non-zero exit code.
 *
 * A per-file list cannot prove structural changes, so untracked files,
 * deletions, renames, config/boundary-source edits and an empty change set fall
 * back to the authoritative full hybrid lint (`lint-hybrid.mjs`) instead of
 * silently passing. This lane is a local pre-commit smoke, not the CI gate:
 * project/affected typecheck and tests stay with `check:changed` and CI
 * (`nx affected`), which this file-level scope deliberately does not replace.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ESLINT_EXTENSIONS,
  classifyPath,
  loadIgnorePatterns,
  planFiles,
} from './lib/git-files.mjs';
import { isResidual } from './eslint-residual.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '..', '..');

/**
 * Files whose change can move lint scope, rules or module boundaries. A fast
 * per-file run cannot prove the new policy globally, so any of these forces the
 * safe full-lint fallback. Keep this list aligned with the sources that feed
 * `lint-hybrid` / `eslint-residual` / the Nx boundary bridge.
 */
const CONFIG_PATTERNS = [
  /(?:^|\/)eslint\.config\.[cm]?[jt]s$/u,
  /(?:^|\/)\.oxlintrc\.json$/u,
  /(?:^|\/)oxlint\.config\.[cm]?[jt]s$/u,
  /(?:^|\/)nx\.json$/u,
  /(?:^|\/)project\.json$/u,
  /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/u,
  /^tools\/quality\/(?:nx-boundary-policy|oxlint-policy|eslint-residual|lint-files|lint-hybrid|lint-affected)\.mjs$/u,
];

const git = (root, args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });

export function isConfigPath(file) {
  return CONFIG_PATTERNS.some((pattern) => pattern.test(file));
}

/** A file is lintable when ESLint can parse it or it owns a residual rule. */
export function isLintable(file, patterns = []) {
  if (classifyPath(file, patterns, ESLINT_EXTENSIONS) === 'checkable') return true;
  // packages/patterns/*.json is a residual @nx/dependency-checks owner but is
  // not an ESLint/JS extension, so accept it explicitly instead of dropping it.
  return isResidual(file);
}

/** Split lintable files into the OXC batch and the ESLint residual batch. */
export function classifyTargets(files, patterns = []) {
  const lintable = [...new Set(files)].filter((file) => isLintable(file, patterns)).sort();
  const oxlintTargets = lintable.filter((file) => ESLINT_EXTENSIONS.has(path.posix.extname(file)));
  const eslintTargets = lintable.filter((file) => isResidual(file));
  return { lintable, oxlintTargets, eslintTargets };
}

/**
 * Reasons a changed set must not be trusted to a per-file list. Returns an empty
 * array for a plain tracked-modification set.
 */
export function detectFallback({ skipped = {}, untracked = [], candidates = [] } = {}) {
  const reasons = [];
  if (untracked.length) reasons.push({ kind: 'untracked', files: untracked });
  if (skipped.deleted?.length) reasons.push({ kind: 'deleted', files: skipped.deleted });
  if (skipped.renamed?.length) reasons.push({ kind: 'renamed', files: skipped.renamed });
  const configFiles = candidates.filter(isConfigPath);
  if (configFiles.length) reasons.push({ kind: 'config', files: configFiles });
  if (candidates.length === 0) reasons.push({ kind: 'empty', files: [] });
  return reasons;
}

export function listUntrackedLintable(root, patterns) {
  return git(root, ['ls-files', '-z', '--others', '--exclude-standard'])
    .split('\0')
    .filter((file) => file && isLintable(file, patterns))
    .sort();
}

/**
 * Build the file-level lint plan. `mode: 'changed'` (default) diffs against a
 * base; `mode: 'files'` lints an explicit list (used by tests and evidence).
 */
export function planFileLint({
  root = process.cwd(),
  mode = 'changed',
  base = 'origin/main',
  head = 'HEAD',
  files,
} = {}) {
  root = path.resolve(root);
  const patterns = loadIgnorePatterns(root);
  const plan = planFiles({ root, mode, base, head, files });
  const candidates = [...new Set(plan.checkable)].filter((file) =>
    existsSync(path.join(root, file)),
  );
  const { lintable, oxlintTargets, eslintTargets } = classifyTargets(candidates, patterns);

  let fallback = { triggered: false, reasons: [] };
  if (mode === 'changed') {
    // planFiles skips untracked (??) files entirely; scan them separately so
    // brand-new files force a safe fallback instead of vanishing silently.
    const untracked = listUntrackedLintable(root, patterns);
    const reasons = detectFallback({ skipped: plan.skipped, untracked, candidates: lintable });
    fallback = { triggered: reasons.length > 0, reasons };
  }
  return {
    root,
    mode,
    targets: lintable,
    oxlintTargets,
    eslintTargets,
    skipped: plan.skipped,
    fallback,
  };
}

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

function spawnEngine(label, executable, args, { cwd, env } = {}) {
  const started = Date.now();
  const result = spawnSync(executable, args, {
    cwd,
    stdio: 'inherit',
    maxBuffer: 64 * 1024 * 1024,
    env: env ?? process.env,
  });
  const status = result.error ? 1 : (result.status ?? 1);
  console.log(`[${label}] exit=${status} timeMs=${Date.now() - started}`);
  return { status, error: result.error };
}

async function fullHybridFallback() {
  const { runHybridLint } = await import('./lint-hybrid.mjs');
  try {
    await runHybridLint();
    return 0;
  } catch (error) {
    console.error(`[lint-files] full fallback failed: ${error}`);
    return 1;
  }
}

/**
 * Run the file-level lane. Returns the process exit code (0 = clean).
 * `plan`, `execute` and `fallback` are injectable for tests.
 */
export async function runFileLint({
  root = process.cwd(),
  mode = 'changed',
  base = 'origin/main',
  head = 'HEAD',
  files,
  plan,
  execute = spawnEngine,
  fallback = fullHybridFallback,
} = {}) {
  root = path.resolve(root);
  const resolved = plan ?? planFileLint({ root, mode, base, head, files });

  if (resolved.fallback?.triggered) {
    const kinds = resolved.fallback.reasons.map((reason) => reason.kind).join(', ');
    console.log(`[lint-files] structural change set (${kinds}); running full lint fallback`);
    return fallback({ plan: resolved });
  }
  if (resolved.targets.length === 0) {
    console.log('lint-files: no lintable changed files');
    return 0;
  }

  let code = 0;
  if (resolved.oxlintTargets.length) {
    const ox = execute('Oxlint', oxlintBin(), resolved.oxlintTargets, { cwd: root });
    if (ox.status !== 0) code = ox.status ?? 1;
  }
  if (resolved.eslintTargets.length) {
    const es = execute(
      'ESLint residual',
      process.execPath,
      [eslintBin(), ...resolved.eslintTargets],
      { cwd: root },
    );
    if (es.status !== 0) code = es.status ?? 1;
  }
  return code;
}

async function main() {
  const argv = process.argv.slice(2);
  let base = 'origin/main';
  let head = 'HEAD';
  let root = process.cwd();
  let mode = 'changed';
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') base = argv[++i];
    else if (argv[i] === '--head') head = argv[++i];
    else if (argv[i] === '--root') root = argv[++i];
    else if (argv[i] === '--files') mode = 'files';
    else if (argv[i].startsWith('--')) throw new Error(`unknown argument ${argv[i]}`);
    else files.push(argv[i]);
  }
  const code = await runFileLint({
    root: path.resolve(root),
    mode: mode === 'files' ? 'files' : 'changed',
    base,
    head,
    files,
  });
  process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
