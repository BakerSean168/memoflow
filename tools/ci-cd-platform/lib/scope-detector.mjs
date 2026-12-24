import { createRequire } from 'node:module';
import path from 'node:path';
import { classifyRisk, webFlowCandidateFiles } from './risk.mjs';
import { selectCiTasks } from './task-selection.mjs';

const require = createRequire(import.meta.url);
export const SCOPE_VERSION = 1;

export const PROJECT_LAYERS = {
  // apps
  web: 'app:web',
  desktop: 'app:desktop',
  api: 'app:backend',
  migrator: 'app:backend',
  mobile: 'app:mobile',
  'ui-storybook': 'app:ui',
  // ui layer
  'app-vue': 'ui',
  'ui-vue-shadcn': 'ui',
  'ui-core': 'ui',
  'app-react': 'ui',
  'ui-react-native': 'ui',
  // domain layer
  relation: 'domain',
  account: 'domain',
  'account-client': 'domain',
  'account-ui': 'ui',
  ai: 'domain',
  'data-portability': 'domain',
  goal: 'domain',
  label: 'domain',
  notification: 'domain',
  routine: 'domain',
  'routine-client': 'domain',
  'routine-contracts': 'shared',
  'routine-ui': 'ui',
  schedule: 'domain',
  'schedule-orchestration': 'domain',
  setting: 'domain',
  task: 'domain',
  // infra layer
  'agent-gateway': 'infra',
  'cloud-auth': 'infra',
  database: 'infra',
  'http-client': 'infra',
  'ipc-client': 'infra',
  repository: 'infra',
  scheduler: 'infra',
  // shared layer
  assets: 'shared',
  patterns: 'shared',
  'powersync-schema': 'shared',
  time: 'shared',
  utils: 'shared',
  // ci / testing
  'ci-cd-platform': 'ci',
  'governance-tools': 'testing',
  'nx-test-system': 'testing',
  'test-system-v2': 'testing',
  '@memoflow/test-utils': 'testing',
};

/**
 * Surfaces whose change invalidates the whole plan: CI definitions, workspace
 * configuration and the CI/tooling sources themselves.
 *
 * `packages/database/` and any `prisma` path are deliberately absent. A schema
 * change is selected through the Nx project graph instead: the schema is part
 * of the database project's `production` inputs, so the database targets and
 * every consumer that declares `^production` (api, migrator, desktop main,
 * integration suites, …) stay selected. Keeping them here forced a full run
 * for every data-layer change, including the Nx-affected path that already
 * covers its consumers.
 */
export const GLOBAL_SURFACE_PATTERNS = [
  /^\.github\//u,
  /^tools\/(?:ci-cd-platform|governance|ci|docker|build|mcp)\//u,
  // The consolidated test tooling home (tools/test/) owns the test system and
  // the Nx test-target plugin; both keep the global-surface semantics their
  // previous directories had.
  /^tools\/test\/(?:system-v2|nx-test-system)\//u,
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|nx\.json|tsconfig[^/]*\.json|eslint\.config\.[^/]+|\.npmrc)$/u,
];

/**
 * Generated/ledger data files that live inside a global-surface directory.
 * Every PR that touches tests must regenerate the inventory and refresh the
 * review registry, so treating them as a global trigger made the narrowing
 * self-defeating: any test change forced a full run. They are exempted by
 * exact path only — the surrounding source (inventory.mjs, scope-detector.mjs,
 * …) keeps triggering a full run. Their correctness stays guarded by the
 * always-on Lint lane, which runs `memoflow:governance-check`
 * (`inventory.mjs --check` + `architecture.mjs --check`).
 */
export const GLOBAL_SURFACE_EXCEPTIONS = Object.freeze([
  'tools/test/system-v2/test-inventory.json',
  'tools/test/system-v2/architecture-review-registry.json',
]);

export function isGlobalSurface(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  return files.some(
    (file) =>
      !GLOBAL_SURFACE_EXCEPTIONS.includes(file) &&
      (GLOBAL_SURFACE_PATTERNS.some((pattern) => pattern.test(file)) || !file.includes('/')),
  );
}

export function resolveProjectOwner(file) {
  if (file.startsWith('apps/')) {
    const seg = file.split('/')[1];
    if (seg === 'storybook') return 'ui-storybook';
    return seg;
  }
  if (file.startsWith('packages/')) {
    const seg = file.split('/')[1];
    if (seg === 'test-utils') return '@memoflow/test-utils';
    return seg;
  }
  if (file.startsWith('tools/')) {
    const segments = file.split('/');
    if (segments[1] === 'test') {
      if (segments[2] === 'system-v2') return 'test-system-v2';
      if (segments[2] === 'nx-test-system') return 'nx-test-system';
    }
    return segments[1];
  }
  return 'memoflow';
}

export function createNxShowProjectsInvocation(args, cwd) {
  const root = path.resolve(cwd);
  const nxCli = require.resolve('nx/bin/nx.js', { paths: [root] });
  return {
    command: process.execPath,
    args: [nxCli, 'show', 'projects', ...args, '--json'],
    bootstrap: path.join(root, 'tools/ci/node-process-bootstrap.cjs'),
  };
}

export async function detectScope({
  root: _root = process.cwd(),
  base = process.env.NX_BASE,
  head = process.env.NX_HEAD,
  full = false,
  files,
} = {}) {
  if (!full && !Array.isArray(files)) {
    throw new Error('detectScope requires the changed file list for non-full scope');
  }

  const risk = classifyRisk(files ?? []);
  const global =
    full ||
    isGlobalSurface((files ?? []).filter((file) => classifyRisk([file]).level !== 'docs')) ||
    ['root', 'release'].includes(risk.level);
  const selection = await selectCiTasks({ files: files ?? [], base, head, full: global });
  const effectiveFull = global || selection.fallback !== null;
  const targets = selection.targets;
  const list = (name) => targets[name].filter((p) => p !== 'memoflow');
  // Resource policy only: never use semantic layers to discard affected Unit,
  // Build, Types or Integration tasks. The combined domain projects stay intact.
  const browserInput = (files ?? []).some(
    (file) =>
      /^(apps\/(web|storybook)\/|apps\/desktop\/src\/renderer\/)/u.test(file) ||
      (file.startsWith('packages/') &&
        !/^packages\/[^/]+\/src\/(?:server|infrastructure-server|electron)\//u.test(file)),
  );
  const webFlowFiles = webFlowCandidateFiles(files ?? []);
  const webFlow =
    effectiveFull ||
    (browserInput &&
      targets['e2e:ai-provider'].includes('web') &&
      webFlowFiles.some((f) => !f.includes('.stories.')) &&
      !(files ?? []).every((f) => f.startsWith('apps/storybook/')));
  return {
    version: SCOPE_VERSION,
    base: base ?? null,
    head: head ?? null,
    full: effectiveFull,
    projects: selection.projects,
    tasks: targets,
    selection: {
      version: 1,
      engine: 'nx-task-inputs',
      fallback: selection.fallback,
      ultracache: selection.ultracache,
      noopTasks: selection.noopTasks,
      unitContractAliases: selection.unitContractAliases,
    },
    unit: list('test').filter((p) => p !== 'ui-storybook'),
    // Coverage measurements are selected separately by Nightly Audit.
    coverage: list('test:coverage'),
    smoke: list('test:smoke'),
    integration: list('test:integration'),
    boundary: list('test:boundary'),
    perf: list('test:perf'),
    webFlow,
    webFlowFiles,
    desktopFlow:
      targets['test:main'].includes('desktop') || targets['test:ipc'].includes('desktop'),
    browserRequired:
      (effectiveFull || browserInput) && targets['test:interaction'].includes('ui-storybook'),
  };
}
