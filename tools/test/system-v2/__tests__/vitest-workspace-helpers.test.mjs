import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const workspaceRoot = process.cwd();

test('app-vue coverage retains the complete Unit collection and stays measurement-only', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `
    import unit from './packages/app-vue/vitest.config.ts';
    import coverage from './packages/app-vue/vitest.store-coverage.config.ts';
    process.stdout.write(JSON.stringify({
      unit: unit.test.include, coverage: coverage.test.include,
      thresholds: coverage.test.coverage.thresholds,
      setupFiles: coverage.test.setupFiles,
    }));
  `,
    ],
    { cwd: workspaceRoot, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.deepEqual(
    config.coverage,
    config.unit,
    'coverage must not discard components/composables',
  );
  assert.equal(config.thresholds, undefined, 'coverage measurement must not gate on percentages');
  assert.deepEqual(config.setupFiles, ['./src/test/setup.ts']);
});

test('workspace packages resolve from source through the @memoflow/source export condition', () => {
  const script = String.raw`
    process.stdout.write(JSON.stringify({
      bare: import.meta.resolve('@memoflow/scheduler'),
      deep: import.meta.resolve('@memoflow/scheduler/client'),
    }));
  `;
  const result = spawnSync(
    process.execPath,
    ['--conditions=@memoflow/source', '--input-type=module', '-e', script],
    {
      cwd: path.join(workspaceRoot, 'packages/schedule'),
      encoding: 'utf8',
    },
  );

  assert.equal(
    result.status,
    0,
    result.stderr || 'failed to resolve workspace package from source',
  );
  const resolved = JSON.parse(result.stdout);
  assert.equal(
    path.normalize(fileURLToPath(resolved.bare)),
    path.normalize(path.join(workspaceRoot, 'packages/scheduler/src/index.ts')),
  );
  assert.equal(
    path.normalize(fileURLToPath(resolved.deep)),
    path.normalize(path.join(workspaceRoot, 'packages/scheduler/src/client/index.ts')),
  );
});
