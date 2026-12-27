import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflowUrl = new URL('../../../.github/workflows/nightly-audit.yml', import.meta.url);

test('coverage is a scheduled/manual full backstop and cannot silently succeed without governed targets', async () => {
  const workflow = await readFile(workflowUrl, 'utf8');
  assert.match(workflow, /schedule:/u);
  assert.match(workflow, /workflow_dispatch:/u);
  assert.doesNotMatch(workflow, /^  push:/mu);
  assert.match(workflow, /GOVERNED_COVERAGE_PROJECTS/u);
  assert.match(
    workflow,
    /Full coverage audit selected no configured targets; refusing a false-green run\.[\s\S]*?exit 1/u,
  );
  assert.match(workflow, /nx run-many -t test:coverage/u);
  assert.match(workflow, /publish-lane-evidence/u);
  assert.doesNotMatch(workflow, /coverage-no-targets/u);
});
test('nightly fails if even one requested coverage target is unavailable', async () => {
  const { jobs } = YAML.parse(await readFile(workflowUrl, 'utf8'));
  const { run } = jobs.coverage.steps.find((step) => step.name === 'Validate coverage targets');
  const validate = (projects) => {
    const result = spawnSync('bash', ['-c', "pnpm() { printf '%s\\n' goal task; }\n" + run], {
      encoding: 'utf8',
      env: { ...process.env, GOVERNED_COVERAGE_PROJECTS: projects },
    });
    if (result.error) throw result.error;
    return result;
  };
  assert.equal(validate('goal,task').status, 0);
  assert.equal(validate('').status, 1);
  const partial = validate('goal,missing');
  assert.equal(partial.status, 1);
  assert.match(partial.stdout, /Missing test:coverage target for 'missing'/u);
});
