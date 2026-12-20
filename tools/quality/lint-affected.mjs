#!/usr/bin/env node
/**
 * Project/affected Oxlint-first lint lane (slice B of #1752).
 *
 * Oxlint stays the primary engine: the Nx `lint-oxc` target lints every file of
 * the affected/project scope. ESLint then re-checks only the residual files of
 * the same scope — the classes Oxlint has no parser or rule for (#1753 matrix),
 * selected by the shared `isResidual` predicate so there is exactly one judge.
 * An ESLint-only error still fails the lane with a non-zero exit code.
 *
 * A project scope cannot prove cross-project or policy-wide changes, so an
 * untracked file, a deletion, a rename, a config/boundary-source edit, an empty
 * change set or an affected set with no lintable project falls back to the
 * authoritative full hybrid lint (`lint-hybrid.mjs`) instead of silently
 * passing. Affected typecheck and tests are untouched: they stay with
 * `nx affected` and CI, which this lane deliberately does not replace.
 *
 * The boundary bridge in `.oxlintrc.json` needs a prepared project graph. A
 * direct Oxlint call without one prints "No cached ProjectGraph is available.
 * The rule will be skipped." and still exits 0, which would silently drop
 * `@nx/enforce-module-boundaries`, so this lane prepares the graph before
 * either engine starts, exactly like the full hybrid gate.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadIgnorePatterns, planFiles } from './lib/git-files.mjs';
import { listResidualFiles } from './eslint-residual.mjs';
import { detectFallback, listUntrackedLintable } from './lint-files.mjs';

const toolDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(toolDir, '..', '..');

const nxBin = () => path.join(workspaceRoot, 'node_modules', 'nx', 'dist', 'bin', 'nx.js');
const eslintBin = () =>
  process.env.QUALITY_ESLINT_BIN ??
  path.join(workspaceRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');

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
    const plan = planFiles({ root, mode: 'changed', base, head });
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

function spawnEngine(label, executable, args, { cwd } = {}) {
  const started = Date.now();
  const result = spawnSync(executable, args, {
    cwd,
    stdio: 'inherit',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NX_DAEMON: 'false' },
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
    console.error(`[lint-affected] full fallback failed: ${error}`);
    return 1;
  }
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

/**
 * Run the lane. Returns the process exit code (0 = clean). `plan`, `execute`,
 * `resolveProjects` and `fallback` are injectable for tests.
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
  fallback = fullHybridFallback,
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
    console.log(`[lint-affected] structural change set (${kinds}); running full lint fallback`);
    return fallback({ plan: resolved });
  }

  if (
    resolved.oxlintProjects.length === 0 &&
    resolved.eslintOnlyProjects.length === 0 &&
    resolved.residualFiles.length === 0
  ) {
    console.log('lint-affected: no lintable project in scope');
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
  let mode = 'affected';
  let project;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') base = argv[++i];
    else if (argv[i] === '--head') head = argv[++i];
    else if (argv[i] === '--root') root = argv[++i];
    else if (argv[i] === '--project') {
      mode = 'project';
      project = argv[++i];
    } else if (argv[i] === '--affected') mode = 'affected';
    else if (argv[i].startsWith('--')) throw new Error(`unknown argument ${argv[i]}`);
    else project = argv[i];
  }
  if (mode === 'project' && !project) throw new Error('--project requires a project name');
  const code = await runAffectedLint({
    root: path.resolve(root),
    mode,
    base,
    head,
    project,
  });
  process.exitCode = code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
