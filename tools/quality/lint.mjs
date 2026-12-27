#!/usr/bin/env node
/**
 * MemoFlow lint CLI.
 *
 * One entrypoint, four scopes. Every scope runs the same two engines in the same
 * order, so there is exactly one judge for a file:
 *
 *   --workspace   Fail-closed full-workspace gate. Nx Oxlint native batching and the
 *                 unsupported-policy ESLint residue are independent and run concurrently.
 *                 This is the authoritative workspace:lint command; it does not change
 *                 the task receipt identity or allow a partial success to pass.
 *   --affected    Project/affected lane. Oxlint stays the primary engine: the Nx
 *                 `lint-oxc` target lints every file of the affected/project scope.
 *                 ESLint then re-checks only the residual files of the same scope —
 *                 the classes Oxlint has no parser or rule for — selected by the shared
 *                 `isResidual` predicate so there is exactly one judge.
 *   --files       File-level fast feedback for changed files. Every changed, lintable
 *                 file goes through the fast OXC engine; ESLint then re-checks only the
 *                 residual files Oxlint cannot cover.
 *   --fix        Modifier. Applies fixes instead of checking, then re-checks the same
 *                 scope so unfixable diagnostics still fail the run.
 *
 * A narrow scope cannot prove structural changes, so untracked files, deletions,
 * renames, config/boundary-source edits and an empty change set fall back to the
 * authoritative full workspace lint instead of silently passing. The narrow lanes are
 * local pre-commit smoke, not the CI gate: project/affected typecheck and tests stay
 * with `check:changed` and CI (`nx affected`), which this file-level scope deliberately
 * does not replace.
 *
 * The boundary bridge in `.oxlintrc.json` needs a prepared project graph. A direct
 * Oxlint call without one prints "No cached ProjectGraph is available. The rule will be
 * skipped." and still exits 0, which would silently drop
 * `@nx/enforce-module-boundaries`, so every scope prepares the graph before either
 * engine starts.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ESLINT_EXTENSIONS,
  classifyPath,
  loadIgnorePatterns,
  planFiles,
} from './lib/git-files.mjs';
import { isResidual, listResidualFiles } from './eslint-residual.mjs';
import { checkBoundaryPolicy } from './oxlint-boundary-config.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '..', '..');

const nxBin = () => path.join(workspaceRoot, 'node_modules', 'nx', 'dist', 'bin', 'nx.js');
function runOxlint(execute, label, args, cwd) {
  const override = process.env.QUALITY_OXLINT_BIN;
  if (override) return execute(label, override, args, { cwd });
  const cli = path.join(workspaceRoot, 'node_modules', 'oxlint', 'bin', 'oxlint');
  return execute(label, process.execPath, [cli, ...args], { cwd });
}
const eslintBin = () =>
  process.env.QUALITY_ESLINT_BIN ??
  path.join(workspaceRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');

const git = (root, args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });

/**
 * Files whose change can move lint scope, rules or module boundaries. A fast
 * per-file run cannot prove the new policy globally, so any of these forces the
 * safe full-lint fallback. Keep this list aligned with the sources that feed
 * the workspace gate / ESLint residual / the Nx boundary bridge.
 */
const CONFIG_PATTERNS = [
  /(?:^|\/)eslint\.config\.[cm]?[jt]s$/u,
  /(?:^|\/)\.oxlintrc\.json$/u,
  /(?:^|\/)oxlint\.config\.[cm]?[jt]s$/u,
  /(?:^|\/)nx\.json$/u,
  /(?:^|\/)project\.json$/u,
  /(?:^|\/)tsconfig(?:\.[\w.-]+)?\.json$/u,
  /^tools\/quality\/(?:nx-boundary-policy|product-time|oxlint-boundary-config|eslint-residual|lint)\.mjs$/u,
];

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
  const plan = planFiles({ root, mode, base, head, files, patterns });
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

/** Fail-closed when a scope hits a project the lane cannot classify. */
export function summarizeProjects(graph, names = []) {
  return [...new Set(names)].sort().map((name) => {
    const node = graph?.nodes?.[name];
    const targets = node?.data?.targets ?? {};
    return {
      name,
      root: node?.data?.root ?? null,
      unknown: !node,
      oxlint: Boolean(targets['lint-oxc']),
      eslint: Boolean(targets.lint),
    };
  });
}

/**
 * Residual files owned by the given project roots. The workspace root project
 * is excluded on purpose: its prefix would turn every residual file in the
 * repository into scope and defeat the whole point of the lane.
 */
export function residualInScope(root, projectRoots = []) {
  const prefixes = projectRoots.filter((item) => item && item !== '.' && item !== '');
  if (!prefixes.length) return [];
  return listResidualFiles(root).filter((file) =>
    prefixes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)),
  );
}

/** Build the affected/project lint plan. `graph` is injectable for tests. */
export function planAffectedLint({
  root = process.cwd(),
  mode = 'affected',
  base = 'origin/main',
  head = 'HEAD',
  projects = [],
  graph,
} = {}) {
  root = path.resolve(root);
  const summarized = summarizeProjects(graph, projects);
  const oxlintProjects = summarized.filter((item) => item.oxlint);
  const eslintOnlyProjects = summarized.filter((item) => !item.oxlint && item.eslint);
  const residualFiles = residualInScope(
    root,
    oxlintProjects.map((item) => item.root),
  );

  let fallback = { triggered: false, reasons: [] };
  if (mode === 'affected') {
    const patterns = loadIgnorePatterns(root);
    const plan = planFiles({ root, mode: 'changed', base, head, patterns });
    const untracked = listUntrackedLintable(root, patterns);
    const reasons = detectFallback({
      skipped: plan.skipped,
      untracked,
      candidates: plan.checkable,
    });
    // A change set that maps to no lintable project cannot be proven narrow.
    if (!summarized.length && !reasons.some((reason) => reason.kind === 'empty')) {
      reasons.push({ kind: 'no-affected-projects', files: [] });
    }
    const unknown = summarized.filter((item) => item.unknown).map((item) => item.name);
    if (unknown.length) reasons.push({ kind: 'unknown-project', files: unknown });
    fallback = { triggered: reasons.length > 0, reasons };
  }

  return {
    root,
    mode,
    projects: summarized.map((item) => item.name),
    oxlintProjects: oxlintProjects.map((item) => item.name),
    eslintOnlyProjects: eslintOnlyProjects.map((item) => item.name),
    residualFiles,
    fallback,
  };
}

/**
 * Arguments that resolve the affected project set. `--with-target=lint` pins
 * the scope to the projects Nx would actually lint: without it, dependents
 * that `nx affected -t lint` never runs widen the residual scope to most of
 * the workspace (measured 1047 residual files instead of 73).
 */
export function affectedProjectsArgs({ base = 'origin/main', head = 'HEAD' } = {}) {
  return [
    nxBin(),
    'show',
    'projects',
    '--affected',
    `--base=${base}`,
    `--head=${head}`,
    '--with-target=lint',
    '--json',
  ];
}

/** Affected projects come from Nx itself so the scope matches `nx affected`. */
export function listAffectedProjects({
  root = process.cwd(),
  base = 'origin/main',
  head = 'HEAD',
} = {}) {
  const result = spawnSync(process.execPath, affectedProjectsArgs({ base, head }), {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NX_DAEMON: 'false' },
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `nx show projects --affected failed: ${result.error ?? result.stderr ?? result.status}`,
    );
  }
  const text = (result.stdout ?? '').trim();
  return text ? JSON.parse(text) : [];
}

function spawnEngine(label, executable, args, { cwd, env } = {}) {
  const started = Date.now();
  const result = spawnSync(executable, args, {
    cwd,
    stdio: 'inherit',
    maxBuffer: 64 * 1024 * 1024,
    env: env ?? { ...process.env, NX_DAEMON: 'false' },
  });
  const status = result.error ? 1 : (result.status ?? 1);
  console.log(`[${label}] exit=${status} timeMs=${Date.now() - started}`);
  return { status, error: result.error };
}

async function runChild(label, command, args) {
  const started = Date.now();
  const result = await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: workspaceRoot,
      stdio: 'inherit',
      env: { ...process.env, NX_DAEMON: 'false' },
    });
    child.once('error', (error) => resolve({ code: 1, error: String(error) }));
    child.once('close', (code, signal) => resolve({ code: code ?? 1, signal }));
  });
  console.log(`[${label}] exit=${result.code} timeMs=${Date.now() - started}`);
  return result;
}

async function fullWorkspaceFallback(label) {
  try {
    await runHybridLint();
    return 0;
  } catch (error) {
    console.error(`[${label}] full fallback failed: ${error}`);
    return 1;
  }
}

/**
 * Fail-closed full-workspace lint gate. Nx Oxlint native batching and the
 * unsupported-policy ESLint residue are independent and run concurrently.
 */
export async function runHybridLint({
  prepareGraph = () =>
    createRequire(import.meta.url)('@nx/devkit').createProjectGraphAsync({ exitOnError: true }),
  execute = runChild,
} = {}) {
  const config = JSON.parse(await readFile(path.join(workspaceRoot, '.oxlintrc.json'), 'utf8'));
  console.log(`[Oxlint policy] ${checkBoundaryPolicy(config)} dependency constraints verified`);

  // ESLint's Nx rule reads the on-disk graph synchronously. Starting it while
  // Oxlint is still building that graph can skip rules or leave a partial locator.
  await prepareGraph();
  const [oxc, residual] = await Promise.all([
    execute('Oxlint', process.execPath, [
      nxBin(),
      'run-many',
      '-t',
      'lint-oxc',
      '--all',
      '--parallel=3',
      '--outputStyle=static',
    ]),
    execute('ESLint residual', process.execPath, [
      path.join(workspaceRoot, 'tools/quality/eslint-residual.mjs'),
    ]),
  ]);
  if (oxc.code !== 0 || residual.code !== 0 || oxc.signal || residual.signal) {
    throw new Error(`Hybrid lint failed: Oxlint=${oxc.code} ESLint-residual=${residual.code}`);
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
  fallback = () => fullWorkspaceFallback('lint'),
} = {}) {
  root = path.resolve(root);
  const resolved = plan ?? planFileLint({ root, mode, base, head, files });

  if (resolved.fallback?.triggered) {
    const kinds = resolved.fallback.reasons.map((reason) => reason.kind).join(', ');
    console.log(`[lint] structural change set (${kinds}); running full lint fallback`);
    return fallback({ plan: resolved });
  }
  if (resolved.targets.length === 0) {
    console.log('lint: no lintable changed files');
    return 0;
  }

  let code = 0;
  if (resolved.oxlintTargets.length) {
    const ox = runOxlint(execute, 'Oxlint', resolved.oxlintTargets, root);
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

/**
 * Run the affected/project lane. Returns the process exit code (0 = clean).
 * `plan`, `execute`, `resolveProjects` and `fallback` are injectable for tests.
 */
export async function runAffectedLint({
  root = process.cwd(),
  mode = 'affected',
  base = 'origin/main',
  head = 'HEAD',
  project,
  graph,
  plan,
  execute = spawnEngine,
  prepareGraph = () =>
    createRequire(import.meta.url)('@nx/devkit').createProjectGraphAsync({ exitOnError: true }),
  resolveProjects = listAffectedProjects,
  fallback = () => fullWorkspaceFallback('lint'),
} = {}) {
  root = path.resolve(root);
  // Both engines depend on the graph: Oxlint's boundary bridge skips itself
  // without a cached graph, and ESLint's Nx rule reads it synchronously.
  const projectGraph = graph ?? (await prepareGraph());

  const projects = plan
    ? []
    : mode === 'project'
      ? [project].filter(Boolean)
      : resolveProjects({ root, base, head });
  const resolved =
    plan ?? planAffectedLint({ root, mode, base, head, projects, graph: projectGraph });

  if (resolved.fallback?.triggered) {
    const kinds = resolved.fallback.reasons.map((reason) => reason.kind).join(', ');
    console.log(`[lint] structural change set (${kinds}); running full lint fallback`);
    return fallback({ plan: resolved });
  }

  if (
    resolved.oxlintProjects.length === 0 &&
    resolved.eslintOnlyProjects.length === 0 &&
    resolved.residualFiles.length === 0
  ) {
    console.log('lint: no lintable project in scope');
    return 0;
  }

  let code = 0;
  if (resolved.oxlintProjects.length) {
    const ox = execute(
      'Oxlint',
      process.execPath,
      [
        nxBin(),
        'run-many',
        '-t',
        'lint-oxc',
        `--projects=${resolved.oxlintProjects.join(',')}`,
        '--parallel=3',
        '--outputStyle=static',
      ],
      { cwd: root },
    );
    if (ox.status !== 0) code = ox.status ?? 1;
  }
  // A project without the Oxlint target keeps its whole-project ESLint coverage
  // instead of silently losing the files Oxlint would have owned.
  if (resolved.eslintOnlyProjects.length) {
    const legacy = execute(
      'ESLint legacy project',
      process.execPath,
      [
        nxBin(),
        'run-many',
        '-t',
        'lint',
        `--projects=${resolved.eslintOnlyProjects.join(',')}`,
        '--parallel=3',
        '--outputStyle=static',
      ],
      { cwd: root },
    );
    if (legacy.status !== 0) code = legacy.status ?? 1;
  }
  if (resolved.residualFiles.length) {
    // Keep command lines below Windows CreateProcess limits while avoiding a
    // repeated plugin/config load on Linux and macOS.
    const chunkSize = process.platform === 'win32' ? 150 : 4000;
    for (let i = 0; i < resolved.residualFiles.length; i += chunkSize) {
      const batch = resolved.residualFiles.slice(i, i + chunkSize);
      const es = execute('ESLint residual', process.execPath, [eslintBin(), ...batch], {
        cwd: root,
      });
      if (es.status !== 0) code = es.status ?? 1;
    }
  }
  return code;
}

/**
 * Decide how to act on the file-scope fallback verdict. Structural reasons force
 * the full fix; a purely empty set is a no-op; anything else is the narrow
 * per-file fix.
 */
export function fixFallbackAction(fallback = {}) {
  const reasons = fallback.reasons ?? [];
  const structural = reasons.filter((reason) => reason.kind !== 'empty');
  if (structural.length) return { action: 'full', reasons };
  if (reasons.length) return { action: 'noop', reasons };
  return { action: 'narrow', reasons: [] };
}

/**
 * Authoritative full fix used for structural change sets and by `--all`.
 * Oxlint runs first across every project, then the pre-existing ESLint
 * `lint --all --fix` gate for the rules Oxlint cannot fix.
 */
export async function runFullFix({ execute = spawnEngine } = {}) {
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
  execute = spawnEngine,
  verify = (resolved) => runFileLint({ root: resolved.root, plan: resolved }),
  fallback = runFullFix,
} = {}) {
  root = path.resolve(root);
  const resolved = plan ?? planFileLint({ root, mode, base, head, files });
  const decision = fixFallbackAction(resolved.fallback);

  if (decision.action === 'full') {
    const kinds = decision.reasons.map((reason) => reason.kind).join(', ');
    console.log(`[lint] structural change set (${kinds}); running full fix fallback`);
    return fallback({ plan: resolved });
  }
  if (decision.action === 'noop' || resolved.targets.length === 0) {
    console.log('lint: no lintable changed files to fix');
    return 0;
  }

  let code = 0;
  if (resolved.oxlintTargets.length) {
    const ox = runOxlint(execute, 'Oxlint --fix', ['--fix', ...resolved.oxlintTargets], root);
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

const SCOPES = new Set(['workspace', 'affected', 'files']);

async function main() {
  // Accept both "--base X" and "--base=X" so CI and shells can use either.
  const argv = process.argv
    .slice(2)
    .flatMap((arg) =>
      arg.startsWith('--') && arg.includes('=') ? arg.split(/=(.*)/su).slice(0, 2) : [arg],
    )
    .filter((arg) => arg !== '');
  let base = 'origin/main';
  let head = 'HEAD';
  let root = process.cwd();
  let scope = 'files';
  let fix = false;
  let all = false;
  let project;
  const files = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') base = argv[++i];
    else if (arg === '--head') head = argv[++i];
    else if (arg === '--root') root = argv[++i];
    else if (arg === '--workspace') scope = 'workspace';
    else if (arg === '--affected') scope = 'affected';
    else if (arg === '--files') scope = 'files';
    else if (arg === '--fix') fix = true;
    else if (arg === '--all') all = true;
    else if (arg === '--project') {
      scope = 'affected';
      project = argv[++i];
    } else if (arg.startsWith('--')) throw new Error(`unknown argument ${arg}`);
    else files.push(arg);
  }
  if (!SCOPES.has(scope)) throw new Error(`unknown lint scope: ${scope}`);
  if (scope === 'affected' && project === undefined && fix) {
    throw new Error('--fix requires --files or --project scope');
  }

  if (fix && all) {
    process.exitCode = await runFullFix();
    return;
  }

  if (fix) {
    process.exitCode = await runFixLint({
      root: path.resolve(root),
      mode: scope === 'files' && files.length ? 'files' : 'changed',
      base,
      head,
      files,
    });
    return;
  }

  if (scope === 'workspace') {
    await runHybridLint();
    process.exitCode = 0;
    return;
  }

  if (scope === 'affected') {
    process.exitCode = await runAffectedLint({
      root: path.resolve(root),
      mode: project === undefined ? 'affected' : 'project',
      base,
      head,
      project,
    });
    return;
  }

  process.exitCode = await runFileLint({
    root: path.resolve(root),
    mode: files.length ? 'files' : 'changed',
    base,
    head,
    files,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
