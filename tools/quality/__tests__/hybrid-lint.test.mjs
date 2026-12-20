import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isResidual, listResidualFiles } from '../eslint-residual.mjs';
import { assertBoundaryPolicyMatches } from '../oxlint-policy.mjs';
import { runHybridLint } from '../lint-hybrid.mjs';
import {
  boundaryAllowOverrides,
  boundaryDisabledFiles,
  boundaryOptionsWithAllow,
  moduleBoundaryOptions,
} from '../nx-boundary-policy.mjs';

const policy = { moduleBoundaryOptions, boundaryAllowOverrides, boundaryDisabledFiles };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const oxlint = path.join(root, 'node_modules', '.bin', 'oxlint');
const eslint = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
const runOx = (file) => spawnSync(oxlint, ['--quiet', file], { cwd: root, encoding: 'utf8' });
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
        await rm(dir, { recursive: true, force: true });
      } catch {
        // already gone: leave it for the next run
      }
    }
  }
}

test('authoritative Nx boundary policy must match the Oxlint bridge exactly', async () => {
  const oxlintConfig = JSON.parse(await readFile(path.join(root, '.oxlintrc.json'), 'utf8'));
  assert.ok(assertBoundaryPolicyMatches(oxlintConfig, policy) >= 31);
  const drift = structuredClone(oxlintConfig);
  drift.rules['@nx/enforce-module-boundaries'][1].depConstraints.pop();
  assert.throws(() => assertBoundaryPolicyMatches(drift, policy));
  drift.jsPlugins = [];
  assert.throws(() => assertBoundaryPolicyMatches(drift, policy));

  // Override drift must fail closed too, not just the base rule: the old guard
  // only compared the first rule and let the file-scoped copies rot (33 vs 35).
  const overrideDrift = structuredClone(oxlintConfig);
  const scheduleOverride = overrideDrift.overrides.find(
    (item) =>
      item.rules?.['@nx/enforce-module-boundaries'] !== undefined &&
      item.files?.[0] === 'packages/schedule-ui/src/test/test-host.ts',
  );
  scheduleOverride.rules['@nx/enforce-module-boundaries'][1].depConstraints.pop();
  assert.throws(() => assertBoundaryPolicyMatches(overrideDrift, policy));

  const exceptionDrift = structuredClone(oxlintConfig);
  const aiOverride = exceptionDrift.overrides.find(
    (item) =>
      item.rules?.['@nx/enforce-module-boundaries'] !== undefined &&
      item.files?.[0] === 'packages/ai-ui/src/**/*.spec.ts',
  );
  aiOverride.rules['@nx/enforce-module-boundaries'][1].checkDynamicDependenciesExceptions = [
    '@memoflow/database',
  ];
  assert.throws(() => assertBoundaryPolicyMatches(exceptionDrift, policy));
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

test('residual selection retains Vue templates, Storybook, product time and JSON rule owners', () => {
  assert.equal(isResidual('packages/app-vue/src/modules/setting/components/AISettings.vue'), true);
  assert.equal(isResidual('packages/ai-ui/src/composables/useAIChatView.ts'), true);
  assert.equal(isResidual('packages/app-react/src/hooks/useTime.tsx'), true);
  assert.equal(isResidual('apps/storybook/src/MyCard.stories.ts'), true);
  assert.equal(isResidual('packages/patterns/tsconfig.json'), true);
  assert.equal(isResidual('packages/ai/src/server/application/provider.ts'), false);
  const paths = listResidualFiles(root);
  assert.ok(paths.length > 500);
  assert.ok(paths.some((p) => p.endsWith('.vue')));
  assert.ok(paths.some((p) => p.endsWith('.stories.ts')));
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

// ============ S0 coverage matrix: allow/deny samples per residual class ============
// Deny cases assert the ESLint owner fails with its rule id; allow cases assert
// the same owner passes. Each case also records the Oxlint outcome. Oxlint 1.98
// still has no parser/rule for Vue templates, Storybook stories, the custom
// product-time AST, application-test import seams or JSON dependency checks, so
// the Oxlint side is 无对应 (no diagnostic / no files) rather than a false pass.

test('Vue template residual: deny v-for without key / allow with key (Oxlint 无对应)', async () => {
  await probe(
    'packages/ai-ui/src/__quality_vue_key_deny.vue',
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
    'packages/ai-ui/src/__quality_vue_key_allow.vue',
    '<template><span v-for="item in items" :key="item">{{ item }}</span></template>\n<script setup lang="ts">const items = [1, 2];</script>\n',
    (file) => {
      const es = runEs(file);
      assert.equal(es.status, 0, es.stdout + es.stderr);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
});

test('Storybook residual: deny story without default export / allow valid story (Oxlint 无对应)', async () => {
  await probe(
    'packages/ui-vue-shadcn/src/components/ui/button/__quality_story_deny.stories.ts',
    "export const Primary = { args: { label: 'Run' } };\n",
    (file) => {
      assert.equal(isResidual(file), true);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.match(es.stdout + es.stderr, /storybook\/default-exports/u);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
      assert.doesNotMatch(ox.stdout + ox.stderr, /storybook\//u);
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

test('product-time AST residual: deny toLocale* formatting / allow @memoflow/time (Oxlint 无对应)', async () => {
  await probe(
    'packages/app-react/src/__quality_time_deny.ts',
    'export const x = new Date().toLocaleDateString();\n',
    (file) => {
      assert.equal(isResidual(file), true);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.match(es.stdout + es.stderr, /no-restricted-syntax/u);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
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

test('application-test import seam residual: deny private infra / allow testing seam (Oxlint 无对应)', async () => {
  await probeIn(
    'packages/ai/src/application-server/__tests__/__quality_apptest_deny.test.ts',
    "import { secret } from '../../infrastructure-server/private-store';\nexport const value = secret;\n",
    (file) => {
      assert.equal(isResidual(file), true);
      const es = runEs(file);
      assert.equal(es.status, 1, es.stdout + es.stderr);
      assert.match(es.stdout + es.stderr, /no-restricted-imports/u);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
  await probeIn(
    'packages/ai/src/application-server/__tests__/__quality_apptest_allow.test.ts',
    "import { seam } from '../testing/seam';\nexport const value = seam;\n",
    (file) => {
      const es = runEs(file);
      assert.equal(es.status, 0, es.stdout + es.stderr);
      const ox = runOx(file);
      assert.equal(ox.status, 0, ox.stdout + ox.stderr);
    },
  );
});

test('patterns JSON residual: @nx/dependency-checks deny/allow, Oxlint cannot lint JSON (无对应)', async () => {
  const manifest = path.join(root, 'packages/patterns/package.json');
  const original = await readFile(manifest, 'utf8');
  const parsed = JSON.parse(original);
  parsed.dependencies.__quality_probe_unused_dep = '1.0.0';
  await writeFile(manifest, `${JSON.stringify(parsed, null, 2)}\n`);
  try {
    const deny = runEs('packages/patterns/package.json');
    assert.equal(deny.status, 1, deny.stdout + deny.stderr);
    assert.match(deny.stdout + deny.stderr, /@nx\/dependency-checks/u);
  } finally {
    await writeFile(manifest, original);
  }
  const allow = runEs('packages/patterns/package.json');
  assert.equal(allow.status, 0, allow.stdout + allow.stderr);
  const ox = runOx('packages/patterns/package.json');
  assert.notEqual(ox.status, 0, 'Oxlint must not claim JSON dependency coverage');
  assert.match(ox.stdout + ox.stderr, /No files found to lint/u);
});
