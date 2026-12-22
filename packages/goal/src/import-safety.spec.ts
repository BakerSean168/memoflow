import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('loads the Goal composition root without initializing a host database', async () => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('DB_HOST', '');
  vi.resetModules();

  const owner = await import('./index');

  expect(owner.createGoalModule).toBeTypeOf('function');
  expect(owner.createGoalPowerSyncRepositories).toBeTypeOf('function');
}, 30_000); // Cold composition-graph transforms can exceed the unit-test default under CI load.

it('loads the Goal mobile seam without initializing a host database', async () => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('DB_HOST', '');
  vi.resetModules();

  const mobile = await import('./mobile');

  expect(mobile.createGoalTaskProgressPowerSyncHandler).toBeTypeOf('function');
  expect(mobile.retractTaskContributionPowerSync).toBeTypeOf('function');
  expect(mobile.createGoalModule).toBeTypeOf('function');
  expect(mobile.GoalWorkspaceQueryService).toBeTypeOf('function');
  expect(mobile.createGoalPowerSyncRepositories).toBeTypeOf('function');
}, 30_000);
