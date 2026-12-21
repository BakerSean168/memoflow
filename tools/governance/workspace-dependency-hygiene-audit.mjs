#!/usr/bin/env node
/**
 * Workspace Dependency Hygiene Audit (#1677 Phase 0).
 *
 * Guards the Phase 0 dependency-hygiene baseline so redundant production
 * dependencies, test-only dependencies left in `dependencies`, undeclared
 * workspace imports and dead manifest exports cannot creep back in.
 *
 * Violations:
 * - `unused-production-dependency` — a `dependencies` entry that neither
 *   production source nor any config references.
 * - `test-only-dependency` — a `dependencies` entry that only tests/stories
 *   import; those belong in `devDependencies`.
 * - `undeclared-dependency` — a `@memoflow/*` import in production source that
 *   the importing workspace does not declare in `dependencies` / `peerDependencies`.
 * - `undeclared-test-dependency` — a `@memoflow/*` import in test/story source
 *   that the importing workspace does not declare in `devDependencies`.
 * - `declared-but-absent-export` — a manifest export whose source entry is gone.
 * - `duplicate-dependency` — the same package declared in both `dependencies`
 *   and `devDependencies`.
 *
 * The whitelists below are deliberately narrow; every entry carries its reason.
 * Do not widen them to make the gate pass — fix the manifest or the config.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..', '..');
const WORKSPACE_ROOTS = ['packages', 'apps'];
const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.mts',
  '.cts',
]);

/** Workspaces intentionally outside the production dependency graph. */
const IGNORED_WORKSPACES = new Set([
  'packages/app-react',
  'apps/mobile',
  'apps/storybook',
  // Generated Prisma client + migrations; `@memoflow/database` is the package's own runtime.
  'packages/database',
  'packages/test-utils',
]);

/**
 * `dependencies` entries that are allowed although no production source
 * imports them. Each entry states why the dependency is kept.
 */
const ALLOWED_PRODUCTION_DEPENDENCIES = new Map([
  [
    'apps/desktop:@memoflow/schedule-ui',
    'The renderer imports `@memoflow/schedule-ui/style.css` only (CSS side-effect, not a JS import). Kept until the schedule UI host split lands in a later phase.',
  ],
  [
    'apps/desktop:@memoflow/task-ui',
    'The renderer imports `@memoflow/task-ui/style.css` only (CSS side-effect via components.css, not a JS import). Kept until the task UI host split lands in a later phase.',
  ],
  [
    'apps/desktop:@memoflow/repository-ui',
    'The renderer imports `@memoflow/repository-ui/style.css` only (CSS side-effect via components.css, not a JS import). Kept until the repository UI host split lands in a later phase.',
  ],
  [
    'apps/migrator:@memoflow/database',
    'Migration runner workspace whose Prisma CLI entrypoints resolve `@memoflow/database` at runtime (not through static source imports).',
  ],
]);

/**
 * Test/story imports allowed without a matching declaration. Each entry needs a
 * concrete reason; prefer fixing the manifest instead.
 *
 * These two are pre-existing (origin/main) test/story imports resolved by the
 * workspace-wide vitest `resolve.alias` table in `vitest.shared.ts`. Declaring
 * them in `devDependencies` would put `devDependencies` edges into the Nx
 * project graph and create build cycles (`ai-ui -> task-ui -> app-vue -> ai-ui`,
 * `schedule-ui -> task-ui -> app-vue -> schedule-ui`), so Phase 0 keeps them
 * undeclared and gates the rest.
 */
const ALLOWED_TEST_DEPENDENCIES = new Map([
  [
    'packages/ai-ui:@memoflow/goal-ui',
    'Test-only vi.mock of goal-ui in useAIGoalWorkflow.spec; resolved via vitest.shared.ts alias. Declaring it would create a devDependency build cycle through app-vue.',
  ],
  [
    'packages/schedule-ui:@memoflow/task-ui',
    'Story-only import of useTaskUiHost in ScheduleCalendarView.stories.ts; resolved via vitest.shared.ts alias. Declaring it would create a devDependency build cycle through app-vue.',
  ],
]);

/** Host-export build entries: `./host` is emitted from `<pkg>-host.ts` in `src/`. */
const HOST_ENTRY_FILES = new Map([
  ['account-ui', 'account-ui-host.ts'],
  ['ai-ui', 'ai-ui-host.ts'],
  ['goal-ui', 'goal-ui-host.ts'],
  ['notification-ui', 'notification-ui-host.ts'],
  ['repository-ui', 'repository-ui-host.ts'],
  ['routine-ui', 'routine-ui-host.ts'],
  ['schedule-ui', 'schedule-ui-host.ts'],
  ['setting-ui', 'setting-ui-host.ts'],
  ['task-ui', 'task-ui-host.ts'],
]);

/**
 * Manifest exports allowed although the matching source entry is missing.
 * Empty by design: `packages/setting` retired `./client` in #1677.
 */
const ALLOWED_DECLARED_ABSENT_EXPORTS = new Map();

/** Packages whose manifests are generated assets without a 1:1 `src` entry. */
const SKIPPED_EXPORT_AUDIT = new Set(['@memoflow/assets', '@memoflow/ui-core']);

const TEST_PATH_PATTERN =
  /(^|\/)(__tests__|__mocks__|__stories__|test|tests|e2e|test-support|specs?)(\/|$)|\.(spec|test|stories)\.(ts|tsx|js|jsx|mts|cts|vue|mdx)$/;
const SOURCE_IMPORT_PATTERN =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"](@memoflow\/[a-z0-9-]+)(?:\/[^'"]*)?['"]/gu;

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function walkFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === 'coverage' ||
      entry.name === '.nx' ||
      entry.name === '.vite-temp' ||
      entry.name === 'playwright-debug-report' ||
      entry.name === 'playwright-desktop-screenshot-report'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function stripCommentsAndCollectImports(file, relPath) {
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  if (!content.includes('@memoflow/')) return [];
  const imports = [];
  const lines = content.split(/\r?\n/);
  let inBlock = false;
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    const blockStart = line.indexOf('/*');
    if (blockStart !== -1) {
      const blockEnd = line.indexOf('*/', blockStart + 2);
      if (blockEnd === -1) {
        line = line.slice(0, blockStart);
        inBlock = true;
      } else {
        line = `${line.slice(0, blockStart)}${line.slice(blockEnd + 2)}`;
      }
    }
    const commentIndex = line.indexOf('//');
    if (commentIndex !== -1) {
      const quoteIndex = line.search(/['"`]/);
      if (quoteIndex === -1 || commentIndex < quoteIndex) line = line.slice(0, commentIndex);
    }
    if (!line.includes('@memoflow/')) continue;
    SOURCE_IMPORT_PATTERN.lastIndex = 0;
    let match;
    while ((match = SOURCE_IMPORT_PATTERN.exec(line))) {
      imports.push({ pkg: match[1], line: index + 1, relPath });
    }
  }
  return imports;
}

function loadWorkspaces(root) {
  const workspaces = [];
  for (const rootName of WORKSPACE_ROOTS) {
    const base = path.join(root, rootName);
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(base, entry.name);
      const manifestPath = path.join(dir, 'package.json');
      if (!existsSync(manifestPath)) continue;
      const relDir = `${rootName}/${entry.name}`;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        continue;
      }
      workspaces.push({
        dir,
        relDir,
        manifest: manifest ?? {},
        ignored: IGNORED_WORKSPACES.has(relDir),
      });
    }
  }
  return workspaces.sort((left, right) => left.relDir.localeCompare(right.relDir));
}

function collectWorkspaceImports(workspaces) {
  const importsByWorkspace = new Map();
  const importsByPackage = new Map();
  for (const workspace of workspaces) {
    if (workspace.ignored) continue;
    const files = walkFiles(path.join(workspace.dir, 'src'));
    const imports = [];
    for (const file of files) {
      imports.push(...stripCommentsAndCollectImports(file, toPosix(path.relative(ROOT, file))));
    }
    importsByWorkspace.set(workspace.relDir, imports);
    for (const usage of imports) {
      if (!importsByPackage.has(usage.pkg)) importsByPackage.set(usage.pkg, []);
      importsByPackage.get(usage.pkg).push(usage);
    }
  }
  return { importsByWorkspace, importsByPackage };
}

function declaredWorkspacePackageNames(workspaces) {
  return new Set(
    workspaces
      .filter((workspace) => !workspace.ignored)
      .map((workspace) => workspace.manifest.name),
  );
}

function auditProductionDependencies(workspace, importsByPackage) {
  const violations = [];
  // Vite emits requires from transitive sources bundled into main.cjs.
  const externalConfig = path.join(workspace.dir, 'runtime-workspace-externals.json');
  const runtimeExternals =
    workspace.relDir === 'apps/desktop' && existsSync(externalConfig)
      ? JSON.parse(readFileSync(externalConfig, 'utf8'))
      : [];
  for (const dep of Object.keys(workspace.manifest.dependencies ?? {})) {
    if (!dep.startsWith('@memoflow/')) continue;
    const key = `${workspace.relDir}:${dep}`;
    if (ALLOWED_PRODUCTION_DEPENDENCIES.has(key)) continue;
    if (runtimeExternals.includes(dep)) continue;
    const usages = (importsByPackage.get(dep) ?? []).filter((usage) =>
      usage.relPath.startsWith(`${workspace.relDir}/`),
    );
    const productionUsages = usages.filter((usage) => !TEST_PATH_PATTERN.test(usage.relPath));
    if (productionUsages.length > 0) continue;
    const testUsages = usages.filter((usage) => TEST_PATH_PATTERN.test(usage.relPath));
    if (testUsages.length > 0) {
      violations.push({
        kind: 'test-only-dependency',
        message: `${workspace.relDir} declares ${dep} in dependencies but only tests/stories reference it (${testUsages[0].relPath}); move it to devDependencies.`,
      });
    } else {
      violations.push({
        kind: 'unused-production-dependency',
        message: `${workspace.relDir} declares ${dep} in dependencies but no source references it.`,
      });
    }
  }
  return violations;
}

function auditUndeclaredImports(workspace, importsByWorkspace, packageNames) {
  const violations = [];
  const dependencies = new Set([
    ...Object.keys(workspace.manifest.dependencies ?? {}),
    ...Object.keys(workspace.manifest.peerDependencies ?? {}),
  ]);
  const testDependencies = new Set([
    ...Object.keys(workspace.manifest.devDependencies ?? {}),
    ...Object.keys(workspace.manifest.dependencies ?? {}),
  ]);
  const seen = new Set();
  for (const usage of importsByWorkspace.get(workspace.relDir) ?? []) {
    if (usage.pkg === workspace.manifest.name) continue;
    if (!packageNames.has(usage.pkg)) continue;
    const isTestPath = TEST_PATH_PATTERN.test(usage.relPath);
    const allowedKey = `${workspace.relDir}:${usage.pkg}`;
    if (isTestPath) {
      if (testDependencies.has(usage.pkg)) continue;
      if (ALLOWED_TEST_DEPENDENCIES.has(allowedKey)) continue;
      const dedupeKey = `test:${allowedKey}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      violations.push({
        kind: 'undeclared-test-dependency',
        message: `${usage.relPath}:${usage.line} imports ${usage.pkg}, but ${workspace.relDir}/package.json does not declare it in devDependencies.`,
      });
      continue;
    }
    if (dependencies.has(usage.pkg)) continue;
    if (ALLOWED_TEST_DEPENDENCIES.has(allowedKey)) continue;
    const dedupeKey = `prod:${allowedKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    violations.push({
      kind: 'undeclared-dependency',
      message: `${usage.relPath}:${usage.line} imports ${usage.pkg}, but ${workspace.relDir}/package.json does not declare it in dependencies.`,
    });
  }
  return violations;
}

function resolveExportCandidates(workspace, entry) {
  const normalized = toPosix(entry)
    .replace(/^\.\//, '')
    .replace(/^dist\//, '');
  const base = normalized.replace(/\.d\.ts$/, '').replace(/\.js$/, '');
  const srcDir = path.join(workspace.dir, 'src');
  const candidates = [
    path.join(srcDir, `${base}.ts`),
    path.join(srcDir, `${base}.tsx`),
    path.join(srcDir, `${base}.vue`),
    path.join(srcDir, `${base}.d.ts`),
    path.join(srcDir, base, 'index.ts'),
    path.join(srcDir, base, 'index.tsx'),
    path.join(srcDir, base, 'index.vue'),
  ];
  if (base.endsWith('.vue')) candidates.push(path.join(srcDir, base));
  if (base === 'host') {
    const hostFile = HOST_ENTRY_FILES.get(workspace.dir.split(path.sep).pop());
    if (hostFile) candidates.push(path.join(srcDir, hostFile));
  }
  return candidates;
}

function auditExportMap(workspace) {
  const violations = [];
  if (SKIPPED_EXPORT_AUDIT.has(workspace.manifest.name)) return violations;
  const exportsMap = workspace.manifest.exports;
  if (!exportsMap || typeof exportsMap !== 'object') return violations;
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (subpath === './package.json' || subpath === '.' || subpath === './style.css') continue;
    if (subpath.includes('*')) continue;
    const entry =
      typeof target === 'string' ? target : (target?.import ?? target?.default ?? target?.types);
    if (typeof entry !== 'string') continue;
    if (!toPosix(entry).startsWith('./dist/')) continue;
    if (resolveExportCandidates(workspace, entry).some((candidate) => existsSync(candidate)))
      continue;
    const key = `${workspace.relDir}:${subpath}`;
    if (ALLOWED_DECLARED_ABSENT_EXPORTS.has(key)) continue;
    violations.push({
      kind: 'declared-but-absent-export',
      message: `${workspace.relDir}/package.json exports "${subpath}" (${entry}) but no matching source entry exists.`,
    });
  }
  return violations;
}

function auditDuplicateDependencies(workspace) {
  const violations = [];
  const dependencies = new Set(Object.keys(workspace.manifest.dependencies ?? {}));
  for (const dep of Object.keys(workspace.manifest.devDependencies ?? {})) {
    if (!dependencies.has(dep)) continue;
    violations.push({
      kind: 'duplicate-dependency',
      message: `${workspace.relDir} declares ${dep} in both dependencies and devDependencies.`,
    });
  }
  return violations;
}

export function runWorkspaceDependencyHygieneAudit(root = ROOT) {
  const workspaces = loadWorkspaces(root);
  const { importsByWorkspace, importsByPackage } = collectWorkspaceImports(workspaces);
  const packageNames = declaredWorkspacePackageNames(workspaces);
  const violations = [];
  for (const workspace of workspaces) {
    if (workspace.ignored) continue;
    violations.push(...auditProductionDependencies(workspace, importsByPackage));
    violations.push(...auditUndeclaredImports(workspace, importsByWorkspace, packageNames));
    violations.push(...auditExportMap(workspace));
    violations.push(...auditDuplicateDependencies(workspace));
  }
  return {
    passed: violations.length === 0,
    violations,
    workspaceCount: workspaces.filter((workspace) => !workspace.ignored).length,
  };
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (isCli) {
  const report = runWorkspaceDependencyHygieneAudit(ROOT);
  if (!report.passed) {
    console.error(
      `[workspace-dependency-hygiene-audit] failed: ${report.violations.length} violation(s) across ${report.workspaceCount} workspace(s)`,
    );
    for (const violation of report.violations) {
      console.error(`- [${violation.kind}] ${violation.message}`);
    }
    process.exit(1);
  }
  console.log(
    `[workspace-dependency-hygiene-audit] passed for ${report.workspaceCount} workspace(s).`,
  );
}
