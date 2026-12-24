import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  analyzeE2EOwnership,
  analyzeE2ERetirement,
  loadE2EOwnership,
  loadE2ERetirement,
} from '../lib/e2e-governance.mjs';
import { buildInventory } from '../lib/test-inventory.mjs';

const root = process.cwd();
const inventory = await buildInventory(root);
const ownership = await loadE2EOwnership(root);
const retirement = await loadE2ERetirement(root);

test('retired route matching rejects profile navigation while allowing the profile-import API', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'e2e-retired-routes-'));
  try {
    await mkdir(path.join(fixture, 'apps/web/e2e'), { recursive: true });
    await writeFile(
      path.join(fixture, 'apps/web/e2e/routes.spec.ts'),
      [
        "page.goto('/profile');",
        "page.goto('/profile?tab=info');",
        "page.goto('/profile/edit');",
        "request.post('/api/v1/data-portability/profile-import/preflight');",
      ].join('\n'),
    );
    const result = await analyzeE2ERetirement(fixture, { ...retirement, retiredSpecs: [] });
    assert.deepEqual(
      result.issues.map((issue) => issue.line),
      [1, 2, 3],
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test('repository E2E ownership is execution-aware and complete', () => {
  assert.equal(inventory.version, 3);
  assert.deepEqual(inventory.e2eGovernance.issues, []);
  assert.equal(inventory.e2eGovernance.countsByLane.required, undefined);
  assert.equal(inventory.e2eGovernance.countsByLane.nightly, 7);
  assert.equal(inventory.e2eGovernance.countsByLane.debug, undefined);
  // Plugin bridge now has its own canonical E2E; the real-package smoke is supplemental.
  assert.equal(inventory.e2eGovernance.countsByRole.canonical, 6);
  assert.equal(inventory.e2eGovernance.countsByRole.diagnostic, undefined);
  // Sync gained a Nightly automation owner (#608); the counts move with the
  // ownership contract rather than with any relaxation of the rules.
  assert.equal(inventory.e2eGovernance.automatedCollectorCount, 3);
  assert.equal(inventory.e2eGovernance.automationBindingCount, 4);

  const goalWorkflow = inventory.primary.find(
    (entry) => entry.path === 'apps/web/e2e/ai/provider-onboarding.spec.ts',
  );
  assert.equal(goalWorkflow?.collectors.length, 1);
  assert.equal(goalWorkflow?.e2eOwnership.primaryCollector, 'apps/web/playwright.config.ts');

  const workspaceIpc = inventory.primary.find(
    (entry) => entry.path === 'apps/desktop/e2e/workspace-ipc.spec.mts',
  );
  assert.equal(workspaceIpc?.e2eOwnership.role, 'canonical');
  assert.equal(workspaceIpc?.e2eOwnership.primaryCollector, 'apps/desktop/playwright.config.ts');

  const goalReference = inventory.collectors.find(
    (collector) => collector.id === 'apps/web/playwright.goal-reference.config.ts',
  );
  assert.equal(goalReference?.e2eOwnership.execution.kind, 'manual');
  assert.equal(goalReference?.e2eOwnership.lane, 'reference');
});

test('repository retirement contract blocks retired E2E surfaces', () => {
  assert.deepEqual(inventory.e2eRetirement.issues, []);
  assert.equal(inventory.e2eRetirement.retiredSpecCount, 49);
  assert.equal(inventory.e2eRetirement.forbiddenReferenceCount, 3);
});

test('collector-only Playwright configs fail closed without an execution contract', async () => {
  const contract = structuredClone(ownership);
  delete contract.collectors['apps/web/playwright.goal-reference.config.ts'];

  const governance = await analyzeE2EOwnership(root, inventory, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.collector === 'apps/web/playwright.goal-reference.config.ts' &&
        issue.reason === 'missing-collector-ownership',
    ),
  );
});

test('required and nightly collectors fail closed without automation ownership', async () => {
  const contract = structuredClone(ownership);
  delete contract.collectors['apps/web/playwright.config.ts'].automation;

  const governance = await analyzeE2EOwnership(root, inventory, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.collector === 'apps/web/playwright.config.ts' &&
        issue.reason === 'missing-automation-owner',
    ),
  );
});

test('declared GitHub workflow automation must bind its target', async () => {
  const contract = structuredClone(ownership);
  contract.collectors['apps/web/playwright.config.ts'].automation[0] = {
    kind: 'github-workflow',
    workflow: '.github/workflows/nightly-audit.yml',
    target: 'web:e2e:missing-audit',
  };

  const governance = await analyzeE2EOwnership(root, inventory, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.collector === 'apps/web/playwright.config.ts' &&
        issue.reason === 'workflow-does-not-bind-target',
    ),
  );
});

test('same-suite E2E overlaps require one explicit primary collector', async () => {
  const contract = structuredClone(ownership);
  contract.specs['apps/web/e2e/ai/provider-onboarding.spec.ts'].primaryCollector =
    'apps/web/playwright.sync.config.ts';

  const governance = await analyzeE2EOwnership(root, inventory, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.path === 'apps/web/e2e/ai/provider-onboarding.spec.ts' &&
        issue.reason === 'primary-collector-does-not-collect-spec',
    ),
  );
});

test('Nx execution contracts must bind the declared Playwright collector', async () => {
  const contract = structuredClone(ownership);
  contract.collectors['apps/web/playwright.config.ts'].execution.target = 'web:e2e:sync';
  delete contract.collectors['apps/web/playwright.config.ts'].execution.entrypoint;

  const governance = await analyzeE2EOwnership(root, inventory, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.collector === 'apps/web/playwright.config.ts' &&
        issue.reason === 'nx-target-does-not-bind-collector',
    ),
  );
});

test('retired spec paths cannot be reintroduced as active E2E files', async () => {
  const contract = structuredClone(retirement);
  contract.retiredSpecs.push({
    path: 'apps/web/e2e/account/account-management.spec.ts',
    reason: 'test fixture for governance validation',
  });

  const governance = await analyzeE2ERetirement(root, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.path === 'apps/web/e2e/account/account-management.spec.ts' &&
        issue.reason === 'retired-spec-reintroduced',
    ),
  );
});

test('retired E2E references are scanned from active browser tests', async () => {
  const contract = structuredClone(retirement);
  contract.forbiddenReferences.push({
    id: 'governance-fixture-current-upload-file',
    needle: 'ai-chat-upload-file',
    reason: 'test fixture for governance validation',
  });

  const governance = await analyzeE2ERetirement(root, contract);
  assert.ok(
    governance.issues.some(
      (issue) =>
        issue.id === 'governance-fixture-current-upload-file' &&
        issue.reason === 'retired-reference' &&
        issue.path === 'apps/web/e2e/local-docker/core-product-phase-e.spec.ts',
    ),
  );
});

test('one-off browser debugging stays on the canonical Web Flow instead of a debug primary lane', async () => {
  const [webProjectSource, packageSource] = await Promise.all([
    readFile('apps/web/project.json', 'utf8'),
    readFile('package.json', 'utf8'),
  ]);
  const webProject = JSON.parse(webProjectSource);
  const packageJson = JSON.parse(packageSource);

  assert.equal(webProject.targets['e2e:debug'], undefined);
  assert.equal(packageJson.scripts['e2e:debug'], 'pnpm nx run web:e2e --configuration=debug');
});
