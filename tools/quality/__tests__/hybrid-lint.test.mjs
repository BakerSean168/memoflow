import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, rm, rmdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import storybook from 'eslint-plugin-storybook';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isResidual, listResidualFiles } from '../eslint-residual.mjs';
import { checkBoundaryPolicy } from '../oxlint-boundary-config.mjs';
import {
  affectedProjectsArgs,
  classifyTargets,
  detectFallback,
  fixFallbackAction,
  planAffectedLint,
  residualInScope,
  runAffectedLint,
  runFileLint,
  runFixLint,
  runFullFix,
  runHybridLint,
} from '../lint.mjs';
import {
  boundaryAllowOverrides,
  boundaryDisabledFiles,
  boundaryOptionsWithAllow,
  moduleBoundaryOptions,
} from '../nx-boundary-policy.mjs';

const policy = { moduleBoundaryOptions, boundaryAllowOverrides, boundaryDisabledFiles };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const oxlint = path.join(root, 'node_modules', 'oxlint', 'bin', 'oxlint');
const eslint = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
// GitHub annotations omit the help text asserted by the parity probes.
const runOx = (file) =>
  spawnSync(process.execPath, [oxlint, '--quiet', '--format=default', file], {
    cwd: root,
    encoding: 'utf8',
  });
const runEs = (file) =>
  spawnSync(process.execPath, [eslint, file], { cwd: root, encoding: 'utf8' });

test('hybrid lint waits for the project graph before starting either lint engine', async () => {
  let ready;
  const graph = new Promise((resolve) => {
    ready = resolve;
  });
  const calls = [];
  const pending = runHybridLint({
    prepareGraph: () => graph,
    execute: async (label) => {
      calls.push(label);
      return { code: 0 };
    },
  });
  await Promise.resolve();
  assert.deepEqual(calls, [], 'lint started while the graph was still unavailable');
  ready();
  await pending;
  assert.deepEqual(calls, ['Oxlint', 'ESLint residual']);
});

test('graph initialization errors fail lint before either engine can skip boundary rules', async () => {
  let started = false;
  await assert.rejects(
    runHybridLint({
      prepareGraph: async () => {
        throw new Error('graph unavailable');
      },
      execute: async () => {
        started = true;
        return { code: 0 };
      },
    }),
    /graph unavailable/u,
  );
  assert.equal(started, false);
});

async function probe(file, content, execute) {
  const destination = path.join(root, file);
  await writeFile(destination, content, { flag: 'wx' });
  try {
    return await execute(file);
  } finally {
    await rm(destination, { force: true });
  }
}

// Like probe, but creates any missing parent directories and removes exactly
// the ones it created (deepest first) so governance audits never see a
// leftover forbidden `application-server` directory.
async function probeIn(file, content, execute) {
  const destination = path.join(root, file);
  const targetDir = path.dirname(destination);
  const created = [];
  for (let dir = targetDir; !existsSync(dir); dir = path.dirname(dir)) created.push(dir);
  await mkdir(targetDir, { recursive: true });
  await writeFile(destination, content, { flag: 'wx' });
  try {
    return await execute(file);
  } finally {
    await rm(destination, { force: true });
    for (const dir of created) {
      try {
        await rmdir(dir);
      } catch {
        // Never delete files created concurrently.
      }
    }
  }
}

test('authoritative Nx boundary policy must match the Oxlint bridge exactly', async () => {
  const oxlintConfig = JSON.parse(await readFile(path.join(root, '.oxlintrc.json'), 'utf8'));
  assert.ok(checkBoundaryPolicy(oxlintConfig, policy) >= 31);
  const drift = structuredClone(oxlintConfig);
  drift.rules['@nx/enforce-module-boundaries'][1].depConstraints.pop();
  assert.throws(() => checkBoundaryPolicy(drift, policy));
  drift.jsPlugins = [];
  assert.throws(() => checkBoundaryPolicy(drift, policy));

  // Override drift must fail closed too, not just the base rule: the old guard
  // only compared the first rule and let the file-scoped copies rot (33 vs 35).
  const overrideDrift = structuredClone(oxlintConfig);
  const scheduleOverride = overrideDrift.overrides.find(
    (item) =>
      item.rules?.['@nx/enforce-module-boundaries'] !== undefined &&
      item.files?.[0] === 'packages/schedule-ui/src/test/test-host.ts',
  );
  scheduleOverride.rules['@nx/enforce-module-boundaries'][1].depConstraints.pop();
  assert.throws(() => checkBoundaryPolicy(overrideDrift, policy));

  const exceptionDrift = structuredClone(oxlintConfig);
  const testOverride = exceptionDrift.overrides.find(
    (item) =>
      item.rules?.['@nx/enforce-module-boundaries'] !== undefined &&
      item.files?.[0] === 'packages/schedule-ui/src/test/test-host.ts',
  );
  testOverride.rules['@nx/enforce-module-boundaries'][1].checkDynamicDependenciesExceptions = [
    '@memoflow/database',
  ];
  assert.throws(() => checkBoundaryPolicy(exceptionDrift, policy));
});

test('eslint.config.ts derives every boundary rule from the canonical policy module', async () => {
  const eslintConfig = (await import(pathToFileURL(path.join(root, 'eslint.config.ts')).href))
    .default;
  const base = eslintConfig.find(
    (item) => item?.rules?.['@nx/enforce-module-boundaries']?.[0] === 'error',
  );
  assert.deepEqual(base.rules['@nx/enforce-module-boundaries'], ['error', moduleBoundaryOptions]);
  const overrides = eslintConfig
    .filter((item) => item.files && item.rules?.['@nx/enforce-module-boundaries']?.[0] === 'error')
    .map((item) => ({
      files: item.files,
      rule: item.rules['@nx/enforce-module-boundaries'],
    }));
  assert.equal(overrides.length, boundaryAllowOverrides.length);
  for (const item of overrides) {
    const spec = boundaryAllowOverrides.find(
      (candidate) => JSON.stringify(candidate.files) === JSON.stringify(item.files),
    );
    assert.ok(spec, `Unexpected ESLint boundary override for ${JSON.stringify(item.files)}`);
    assert.deepEqual(item.rule, ['error', boundaryOptionsWithAllow(spec.allow)]);
  }
});

test('residual selection retains only Vue and nested JSON owners', () => {
  assert.equal(isResidual('packages/app-vue/src/modules/setting/components/AISettings.vue'), true);
  assert.equal(isResidual('packages/account-ui/src/composables/useAuthenticationStore.ts'), false);
  assert.equal(isResidual('packages/app-react/src/hooks/useTime.tsx'), false);
  assert.equal(isResidual('apps/storybook/src/MyCard.stories.ts'), false);
  assert.equal(isResidual('packages/patterns/tsconfig.json'), true);
  assert.equal(isResidual('packages/ai/src/server/application/provider.ts'), false);
  const paths = listResidualFiles(root);
  assert.ok(paths.length > 500);
  assert.ok(paths.some((p) => p.endsWith('.vue')));
  assert.ok(paths.every((p) => /\.(vue|json)$/u.test(p)));
});

test('Oxlint must reject AI client importing forbidden Task server package', async () => {
  await probe(
    'packages/ai-client/src/__quality_oxc_boundary_probe.ts',
    "import { value } from '@memoflow/task';\nexport const x = value;\n",
    (file) => {
      const result = runOx(file);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /enforce-module-boundaries|scope:ai/u);
    },
  );
});

test('Oxlint must reject production test-only imports while allowing the test seam', async () => {
  await probe(
    'packages/ai/src/__quality_oxc_import_probe.ts',
    "import { anIdentityId } from '@memoflow/test-utils/fixtures';\nexport const x = anIdentityId;\n",
    (file) => {
      const result = runOx(file);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /no-restricted-imports/u);
    },
  );
  const allowed = runOx('packages/time/src/engine/date-fns-engine.ts');
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
});

// Run the same inputs through both CLIs. Vue and JSON deliberately differ.
test('Storybook bridge follows the installed recommended story rules', async () => {
  const config = JSON.parse(await readFile(path.join(root, '.oxlintrc.json'), 'utf8'));
  const recommended = storybook.configs['flat/recommended'].find(
    (item) => item.rules?.['storybook/default-exports'],
  );
  const bridge = config.overrides.find((item) => item.rules?.['storybook/default-exports']);
  assert.deepEqual(
    bridge.rules,
    Object.fromEntries(
      Object.entries(recommended.rules).filter(([key]) => key.startsWith('storybook/')),
    ),
  );
});

test('Vue template residual: deny v-for without key / allow with key (Oxlint 无对应)', async () => {
  await probe(
    'packages/account-ui/src/__quality_vue_key_deny.vue',
    '<template><span v-for="item in items">{{ item }}</span></template>\n<script setup lang="ts">const items = [1, 2];</script>\n',
    (file) => {
      assert.equal(isResidual(file), true);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.match(es.stdout + es.stderr, /vue\/require-v-for-key/u);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
      assert.doesNotMatch(ox.stdout + ox.stderr, /vue\//u);
    },
  );
  await probe(
    'packages/account-ui/src/__quality_vue_key_allow.vue',
    '<template><span v-for="item in items" :key="item">{{ item }}</span></template>\n<script setup lang="ts">const items = [1, 2];</script>\n',
    (file) => {
      const es = runEs(file);
      assert.equal(es.status, 0, es.stdout + es.stderr);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
});

test('Storybook bridge: deny story without default export / allow valid story', async () => {
  await probe(
    'packages/ui-vue-shadcn/src/components/ui/button/__quality_story_deny.stories.ts',
    "export const Primary = { args: { label: 'Run' } };\n",
    (file) => {
      assert.equal(isResidual(file), false);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.match(es.stdout + es.stderr, /storybook\/default-exports/u);
      const ox = runOx(file);
      assert.equal(ox.status, 1, ox.stdout + ox.stderr);
      assert.match(ox.stdout, /storybook\(default-exports\)/u);
    },
  );
  await probe(
    'packages/ui-vue-shadcn/src/components/ui/button/__quality_story_allow.stories.ts',
    "export default { title: 'Probe' };\nexport const Primary = {};\n",
    (file) => {
      const es = runEs(file);
      assert.equal(es.status, 0, es.stdout + es.stderr);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
});

test('product-time bridge: deny toLocale* formatting / allow @memoflow/time', async () => {
  await probe(
    'packages/app-react/src/__quality_time_deny.ts',
    `export function formatDate() {}
export const formatTimestamp = () => 0;
export const x = [new Date().toLocaleDateString(), new Date().toLocaleTimeString(), new Date()?.toLocaleString()];
`,
    (file) => {
      assert.equal(isResidual(file), false);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.equal(es.stdout.match(/no-restricted-syntax/gu)?.length, 5);
      const ox = runOx(file);
      assert.equal(ox.status, 1, ox.stdout + ox.stderr);
      assert.equal(ox.stdout.match(/product-time\(no-private-format\)/gu)?.length, 5);
    },
  );
  await probe(
    'packages/app-react/src/__quality_time_allow.ts',
    "import { format } from '@memoflow/time';\nexport const stamp = format(0, 'yyyy-MM-dd');\n",
    (file) => {
      const es = runEs(file);
      assert.equal(es.status, 0, es.stdout + es.stderr);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
});

test('product-time excludes tests and stories in both engines', async () => {
  for (const ext of ['test.tsx', 'stories.ts']) {
    await probe(
      `packages/account-ui/src/__quality_time_allow.${ext}`,
      "export default { title: 'Probe' };\nexport const Primary = { args: { stamp: new Date().toLocaleString() } };\n",
      (file) => {
        for (const run of [runEs, runOx]) {
          const result = run(file);
          assert.equal(result.status, 0, result.stdout + result.stderr);
        }
      },
    );
  }
});

for (const [project, name, denied] of [
  ['ai', '__tests__/nested/probe.ts', '../infrastructure-server/private-store'],
  ['ai', 'probe.spec.ts', '../../api/private'],
  ['repository', '__tests__/probe.ts', '../../api/private'],
  ['repository', 'nested/probe.test.ts', '../../infrastructure-server/private-store'],
]) {
  test(`application-test imports agree for ${project}/${name}`, async () => {
    const file = `packages/${project}/src/application-server/${name}`;
    for (const [source, status] of [
      [denied, 1],
      ['../../testing/seam', 0],
    ]) {
      await probeIn(file, `import { value } from '${source}';\nexport { value };\n`, () => {
        for (const run of [runEs, runOx]) {
          const result = run(file);
          const output = result.stdout + result.stderr;
          assert.equal(result.status, status, output);
          if (status) {
            assert.match(output, /no-restricted-imports/u);
            assert.match(output, /application tests must use/u);
          }
        }
      });
    }
  });
}

test('patterns JSON residual: @nx/dependency-checks deny/allow, Oxlint cannot lint JSON (无对应)', async () => {
  const manifest = path.join(root, 'packages/patterns/package.json');
  const original = await readFile(manifest, 'utf8');
  const parsed = JSON.parse(original);
  parsed.dependencies.__quality_probe_unused_dep = '1.0.0';
  // ESLint 10 resolves the nested config from the stdin filename. Keep the
  // tracked manifest intact even if the test is interrupted.
  const deny = spawnSync(process.execPath, [eslint, '--stdin', '--stdin-filename', manifest], {
    cwd: root,
    encoding: 'utf8',
    input: JSON.stringify(parsed),
  });
  assert.equal(deny.status, 1, deny.stdout + deny.stderr);
  assert.match(deny.stdout, /@nx\/dependency-checks/u);
  assert.match(deny.stdout, /__quality_probe_unused_dep/u);
  const allow = runEs('packages/patterns/package.json');
  assert.equal(allow.status, 0, allow.stdout + allow.stderr);
  const ox = runOx('packages/patterns/package.json');
  assert.notEqual(ox.status, 0, 'Oxlint must not claim JSON dependency coverage');
  assert.match(ox.stdout + ox.stderr, /No files found to lint/u);
});

// ============ #1752 片 A: file-level Oxlint-first + ESLint residual ============

test('file-level classify splits the OXC batch from the ESLint residual batch', () => {
  const { lintable, oxlintTargets, eslintTargets } = classifyTargets([
    'packages/time/src/a.ts',
    'packages/account-ui/src/components/B.vue',
    'packages/app-react/src/hooks/useTime.tsx',
    'packages/patterns/package.json',
    'docs/readme.md',
    'packages/ai/src/server/x.ts',
  ]);
  // Docs are not lintable; the residual JSON owner survives even though it is
  // not an ESLint/JS extension and would otherwise be dropped.
  assert.deepEqual(lintable, [
    'packages/account-ui/src/components/B.vue',
    'packages/ai/src/server/x.ts',
    'packages/app-react/src/hooks/useTime.tsx',
    'packages/patterns/package.json',
    'packages/time/src/a.ts',
  ]);
  assert.deepEqual(oxlintTargets, [
    'packages/account-ui/src/components/B.vue',
    'packages/ai/src/server/x.ts',
    'packages/app-react/src/hooks/useTime.tsx',
    'packages/time/src/a.ts',
  ]);
  assert.deepEqual(eslintTargets, [
    'packages/account-ui/src/components/B.vue',
    'packages/patterns/package.json',
  ]);
});

test('fallback reasons cover untracked, deleted, renamed, config and empty sets', () => {
  const kinds = (input) => detectFallback(input).map((reason) => reason.kind);
  assert.deepEqual(kinds({ skipped: {}, candidates: ['a.ts'] }), []);
  assert.deepEqual(kinds({ skipped: { deleted: ['x.ts'] }, candidates: ['a.ts'] }), ['deleted']);
  assert.deepEqual(
    kinds({ skipped: { renamed: [{ from: 'a.ts', to: 'b.ts' }] }, candidates: ['b.ts'] }),
    ['renamed'],
  );
  assert.deepEqual(kinds({ skipped: {}, untracked: ['new.ts'], candidates: ['a.ts'] }), [
    'untracked',
  ]);
  assert.deepEqual(kinds({ skipped: {}, candidates: ['nx.json'] }), ['config']);
  assert.deepEqual(kinds({ skipped: {}, candidates: ['tools/quality/nx-boundary-policy.mjs'] }), [
    'config',
  ]);
  assert.deepEqual(kinds({ skipped: {}, candidates: ['tools/quality/product-time.mjs'] }), [
    'config',
  ]);
  assert.deepEqual(kinds({ skipped: {}, candidates: [] }), ['empty']);
});

test('file-level runner calls Oxlint first, then ESLint only on residual files', async () => {
  const calls = [];
  const code = await runFileLint({
    root: process.cwd(),
    plan: {
      targets: ['a.ts', 'b.vue'],
      oxlintTargets: ['a.ts', 'b.vue'],
      eslintTargets: ['b.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    execute: (label, executable, args) => {
      calls.push({ label, args });
      return { status: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((call) => call.label),
    ['Oxlint', 'ESLint residual'],
  );
  assert.deepEqual(calls[0].args, [oxlint, 'a.ts', 'b.vue']);
  assert.ok(calls[1].args.includes('b.vue'));
  assert.ok(!calls[1].args.includes('a.ts'), 'ESLint must not re-check non-residual files');
});

test('file-level runner skips ESLint when the change set has no residual files', async () => {
  const labels = [];
  const code = await runFileLint({
    root: process.cwd(),
    plan: {
      targets: ['a.ts'],
      oxlintTargets: ['a.ts'],
      eslintTargets: [],
      fallback: { triggered: false, reasons: [] },
    },
    execute: (label) => {
      labels.push(label);
      return { status: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(labels, ['Oxlint']);
});

test('file-level runner blocks on an ESLint-only error even when Oxlint passes', async () => {
  const code = await runFileLint({
    root: process.cwd(),
    plan: {
      targets: ['b.vue'],
      oxlintTargets: ['b.vue'],
      eslintTargets: ['b.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    execute: (label) => ({ status: label === 'ESLint residual' ? 2 : 0 }),
  });
  assert.equal(code, 2);
});

test('file-level runner routes structural change sets to the full lint fallback', async () => {
  let fellBack = false;
  const code = await runFileLint({
    root: process.cwd(),
    plan: {
      targets: ['a.ts'],
      oxlintTargets: ['a.ts'],
      eslintTargets: [],
      fallback: { triggered: true, reasons: [{ kind: 'untracked', files: ['new.ts'] }] },
    },
    execute: () => {
      throw new Error('engines must not run on a structural change set');
    },
    fallback: async () => {
      fellBack = true;
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(fellBack, true);
});

test('file-level lane still blocks an ESLint-only residual error with real engines', async () => {
  await probe(
    'packages/account-ui/src/__quality_file_lint_deny.vue',
    '<template><span v-for="x in [1]">{{ x }}</span></template>\n',
    async (file) => {
      const code = await runFileLint({ root, mode: 'files', files: [file] });
      assert.equal(code, 1, 'ESLint-only residual error must fail the file-level lane');
    },
  );
});

test('file-level lane passes a clean non-residual file with real engines', async () => {
  await probe(
    'packages/time/src/__quality_file_lint_clean.ts',
    'export const answer = 42;\n',
    async (file) => {
      const code = await runFileLint({ root, mode: 'files', files: [file] });
      assert.equal(code, 0);
    },
  );
});

// ============ #1752 片 B: affected/project Oxlint-first + ESLint residual ============

const affectedGraph = {
  nodes: {
    'app-react': { data: { root: 'packages/app-react', targets: { lint: {}, 'lint-oxc': {} } } },
    time: { data: { root: 'packages/time', targets: { lint: {}, 'lint-oxc': {} } } },
    mobile: { data: { root: 'apps/mobile', targets: { lint: {} } } },
    memoflow: { data: { root: '.', targets: { 'docs-check': {} } } },
    'account-ui': { data: { root: 'packages/account-ui', targets: { lint: {}, 'lint-oxc': {} } } },
  },
};

const cleanGraph = async () => ({ nodes: {} });

test('affected plan keeps Oxlint projects apart from legacy ESLint-only projects', () => {
  const plan = planAffectedLint({
    root,
    mode: 'project',
    projects: ['time', 'account-ui', 'mobile', 'memoflow'],
    graph: affectedGraph,
  });
  assert.deepEqual(plan.oxlintProjects, ['account-ui', 'time']);
  // A project without the Oxlint target keeps whole-project ESLint; the root
  // project has no lint target at all and is skipped, as before.
  assert.deepEqual(plan.eslintOnlyProjects, ['mobile']);
  assert.deepEqual(plan.projects, ['account-ui', 'memoflow', 'mobile', 'time']);
  assert.ok(plan.residualFiles.length > 0);
  assert.ok(
    plan.residualFiles.every(
      (file) => file.startsWith('packages/account-ui/') || file.startsWith('packages/time/'),
    ),
    'residual scope must stay inside the affected projects',
  );
  assert.ok(
    !plan.residualFiles.some((file) => file.startsWith('packages/app-react/')),
    'an unaffected residual project must not leak into scope',
  );
});

test('affected resolution pins the scope to the Nx lint target', () => {
  const args = affectedProjectsArgs({ base: 'origin/main', head: 'HEAD' }).slice(2);
  // Without --with-target=lint, every dependent project would widen the
  // residual scope far beyond what "nx affected -t lint" ever linted.
  assert.ok(args.includes('--with-target=lint'));
  assert.ok(args.includes('--base=origin/main'));
  assert.ok(args.includes('--head=HEAD'));
});

test('residual scope never widens to the workspace root project', () => {
  assert.deepEqual(residualInScope(root, ['.']), []);
  assert.deepEqual(residualInScope(root, []), []);
  const scoped = residualInScope(root, ['packages/time']);
  assert.ok(scoped.every((file) => file.startsWith('packages/time/')));
});

test('affected plan fails closed on a project missing from the graph', () => {
  const plan = planAffectedLint({
    root,
    base: 'HEAD~1',
    head: 'HEAD',
    projects: ['__quality_unknown_project__'],
    graph: affectedGraph,
  });
  assert.ok(plan.fallback.reasons.some((reason) => reason.kind === 'unknown-project'));
});

test('explicit project scope never falls back on a structural change set', () => {
  const plan = planAffectedLint({
    root,
    mode: 'project',
    projects: ['time'],
    graph: affectedGraph,
  });
  assert.equal(plan.fallback.triggered, false);
});

test('affected runner calls Oxlint first, then ESLint only on residual files', async () => {
  const calls = [];
  const code = await runAffectedLint({
    root,
    plan: {
      oxlintProjects: ['time'],
      eslintOnlyProjects: [],
      residualFiles: ['packages/account-ui/src/a.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    prepareGraph: cleanGraph,
    execute: (label, executable, args) => {
      calls.push({ label, args });
      return { status: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((call) => call.label),
    ['Oxlint', 'ESLint residual'],
  );
  assert.ok(calls[0].args.includes('lint-oxc'));
  assert.ok(calls[0].args.includes('--projects=time'));
  assert.deepEqual(calls[1].args.slice(1), ['packages/account-ui/src/a.vue']);
});

test('affected runner blocks on an ESLint-only error even when Oxlint passes', async () => {
  const code = await runAffectedLint({
    root,
    plan: {
      oxlintProjects: ['time'],
      eslintOnlyProjects: [],
      residualFiles: ['packages/account-ui/src/a.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    prepareGraph: cleanGraph,
    execute: (label) => ({ status: label === 'ESLint residual' ? 2 : 0 }),
  });
  assert.equal(code, 2);
});

test('affected runner keeps whole-project ESLint for a project without Oxlint coverage', async () => {
  const calls = [];
  const code = await runAffectedLint({
    root,
    plan: {
      oxlintProjects: [],
      eslintOnlyProjects: ['mobile'],
      residualFiles: [],
      fallback: { triggered: false, reasons: [] },
    },
    prepareGraph: cleanGraph,
    execute: (label, executable, args) => {
      calls.push({ label, args });
      return { status: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((call) => call.label),
    ['ESLint legacy project'],
  );
  assert.ok(calls[0].args.includes('--projects=mobile'));
});

test('affected runner skips both engines when the scope holds nothing lintable', async () => {
  const code = await runAffectedLint({
    root,
    plan: {
      oxlintProjects: [],
      eslintOnlyProjects: [],
      residualFiles: [],
      fallback: { triggered: false, reasons: [] },
    },
    prepareGraph: cleanGraph,
    execute: () => {
      throw new Error('engines must not run on an empty scope');
    },
  });
  assert.equal(code, 0);
});

test('affected runner routes structural change sets to the full lint fallback', async () => {
  let fellBack = false;
  const code = await runAffectedLint({
    root,
    plan: {
      oxlintProjects: ['time'],
      eslintOnlyProjects: [],
      residualFiles: [],
      fallback: { triggered: true, reasons: [{ kind: 'untracked', files: ['new.ts'] }] },
    },
    prepareGraph: cleanGraph,
    execute: () => {
      throw new Error('engines must not run on a structural change set');
    },
    fallback: async () => {
      fellBack = true;
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(fellBack, true);
});

test('affected lane still blocks an ESLint-only residual error with real engines', async () => {
  await probe(
    'packages/account-ui/src/__quality_affected_deny.vue',
    '<template><span v-for="x in [1]">{{ x }}</span></template>\n',
    async (file) => {
      const code = await runAffectedLint({
        root,
        plan: {
          oxlintProjects: [],
          eslintOnlyProjects: [],
          residualFiles: [file],
          fallback: { triggered: false, reasons: [] },
        },
        prepareGraph: cleanGraph,
      });
      assert.equal(code, 1, 'an ESLint-only residual error must fail the affected lane');
    },
  );
});

test('affected lane passes a clean residual file with real engines', async () => {
  await probe(
    'packages/account-ui/src/__quality_affected_clean.vue',
    '<template><span>OK</span></template>\n',
    async (file) => {
      const code = await runAffectedLint({
        root,
        plan: {
          oxlintProjects: [],
          eslintOnlyProjects: [],
          residualFiles: [file],
          fallback: { triggered: false, reasons: [] },
        },
        prepareGraph: cleanGraph,
      });
      assert.equal(code, 0);
    },
  );
});

// ============ #1752 片 C: lint:fix Oxlint --fix first + residual ESLint --fix ============

test('fix lane routes structural change sets to full, empty to no-op, plain sets to narrow', () => {
  assert.equal(fixFallbackAction({ reasons: [] }).action, 'narrow');
  assert.equal(
    fixFallbackAction({ reasons: [{ kind: 'untracked', files: ['x.ts'] }] }).action,
    'full',
  );
  assert.equal(
    fixFallbackAction({ reasons: [{ kind: 'deleted', files: ['x.ts'] }] }).action,
    'full',
  );
  assert.equal(fixFallbackAction({ reasons: [{ kind: 'renamed', files: [] }] }).action, 'full');
  assert.equal(
    fixFallbackAction({ reasons: [{ kind: 'config', files: ['nx.json'] }] }).action,
    'full',
  );
  assert.equal(fixFallbackAction({ reasons: [{ kind: 'empty', files: [] }] }).action, 'noop');
  // A structural reason stays structural even when the set also looks empty.
  assert.equal(
    fixFallbackAction({ reasons: [{ kind: 'empty' }, { kind: 'untracked', files: ['a.ts'] }] })
      .action,
    'full',
  );
});

test('fix lane runs Oxlint --fix first, then ESLint --fix only on residual files, then re-checks', async () => {
  const calls = [];
  let verified;
  const code = await runFixLint({
    root: process.cwd(),
    plan: {
      root: process.cwd(),
      targets: ['a.ts', 'b.vue'],
      oxlintTargets: ['a.ts', 'b.vue'],
      eslintTargets: ['b.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    execute: (label, executable, args) => {
      calls.push({ label, args });
      return { status: 0 };
    },
    verify: (resolved) => {
      verified = resolved;
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((call) => call.label),
    ['Oxlint --fix', 'ESLint --fix residual'],
  );
  assert.deepEqual(calls[0].args, [oxlint, '--fix', 'a.ts', 'b.vue']);
  assert.ok(calls[1].args.includes('--fix'));
  assert.ok(calls[1].args.includes('b.vue'));
  assert.ok(!calls[1].args.includes('a.ts'), 'ESLint must not fix non-residual files');
  // The exact same plan is re-checked so an unfixable error cannot pass silently.
  assert.deepEqual(verified.targets, ['a.ts', 'b.vue']);
});

test('fix lane reports non-zero when an ESLint-only error remains unfixable after fix', async () => {
  const code = await runFixLint({
    root: process.cwd(),
    plan: {
      targets: ['b.vue'],
      oxlintTargets: ['b.vue'],
      eslintTargets: ['b.vue'],
      fallback: { triggered: false, reasons: [] },
    },
    execute: () => ({ status: 0 }),
    verify: () => 2,
  });
  assert.equal(code, 2);
});

test('fix lane routes structural change sets to the full fix fallback without running engines', async () => {
  let fellBack = false;
  let ran = false;
  const code = await runFixLint({
    root: process.cwd(),
    plan: {
      targets: ['a.ts'],
      oxlintTargets: ['a.ts'],
      eslintTargets: [],
      fallback: { triggered: true, reasons: [{ kind: 'untracked', files: ['new.ts'] }] },
    },
    execute: () => {
      ran = true;
      return { status: 0 };
    },
    verify: () => {
      ran = true;
      return 0;
    },
    fallback: async () => {
      fellBack = true;
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(fellBack, true);
  assert.equal(ran, false);
});

test('fix lane is a no-op on an empty change set without touching the full fix', async () => {
  let ran = false;
  let fellBack = false;
  const code = await runFixLint({
    root: process.cwd(),
    plan: {
      targets: [],
      oxlintTargets: [],
      eslintTargets: [],
      fallback: { triggered: true, reasons: [{ kind: 'empty', files: [] }] },
    },
    execute: () => {
      ran = true;
      return { status: 0 };
    },
    verify: () => {
      ran = true;
      return 0;
    },
    fallback: async () => {
      fellBack = true;
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(ran, false);
  assert.equal(fellBack, false);
});

test('full fix runs Oxlint --fix across all projects before the ESLint full fix', async () => {
  const calls = [];
  const code = await runFullFix({
    execute: (label, executable, args) => {
      calls.push({ label, args });
      return { status: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((call) => call.label),
    ['Oxlint --fix (full)', 'ESLint --fix (full)'],
  );
  assert.ok(calls[0].args.includes('lint-oxc'));
  assert.ok(calls[0].args.includes('--fix'));
  assert.ok(calls[0].args.includes('--all'));
  assert.ok(calls[1].args.includes('lint'));
  assert.ok(calls[1].args.includes('--fix'));
  assert.ok(calls[1].args.includes('--all'));
});

test('fix lane applies an Oxlint-only fix and is idempotent on a second run', async () => {
  await probe(
    'packages/time/src/__quality_fix_oxc.ts',
    'export function demo() {\n  const arr = new Array();\n  return arr;\n}\n',
    async (file) => {
      const first = await runFixLint({ root, mode: 'files', files: [file] });
      assert.equal(first, 0);
      const afterFirst = await readFile(path.join(root, file), 'utf8');
      assert.match(afterFirst, /\[\]/u, 'Oxlint --fix must convert new Array() to []');
      const second = await runFixLint({ root, mode: 'files', files: [file] });
      assert.equal(second, 0);
      const afterSecond = await readFile(path.join(root, file), 'utf8');
      assert.equal(afterSecond, afterFirst, 'a repeated fix run must add no changes');
    },
  );
});

test('fix lane applies an ESLint-only residual fix on a Vue SFC', async () => {
  await probe(
    'packages/account-ui/src/__quality_fix_vue.vue',
    "<template><div>{{ foo }}</div></template>\n<script>\nexport default {\n  props: { foo: { type: 'String' } },\n};\n</script>\n",
    async (file) => {
      const code = await runFixLint({ root, mode: 'files', files: [file] });
      assert.equal(code, 0);
      const fixed = await readFile(path.join(root, file), 'utf8');
      assert.match(fixed, /type: String/u, 'ESLint must fix the constructor type');
      assert.doesNotMatch(fixed, /type: 'String'/u);
    },
  );
});

test('fix lane exits non-zero when an ESLint-only residual error is not auto-fixable', async () => {
  await probe(
    'packages/account-ui/src/__quality_fix_unfixable.vue',
    '<template><span v-for="item in items">{{ item }}</span></template>\n<script setup lang="ts">const items = [1, 2];</script>\n',
    async (file) => {
      const code = await runFixLint({ root, mode: 'files', files: [file] });
      assert.equal(code, 1, 'unfixable vue/require-v-for-key must fail the fix lane');
    },
  );
});

test('fix lane leaves a clean file untouched and exits zero', async () => {
  await probe(
    'packages/time/src/__quality_fix_clean.ts',
    'export const answer = 42;\n',
    async (file) => {
      const before = await readFile(path.join(root, file), 'utf8');
      const code = await runFixLint({ root, mode: 'files', files: [file] });
      assert.equal(code, 0);
      const after = await readFile(path.join(root, file), 'utf8');
      assert.equal(after, before, 'a clean file must not be rewritten');
    },
  );
});
