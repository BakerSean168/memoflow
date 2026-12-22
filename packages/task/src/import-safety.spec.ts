import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('loads the Task composition root without initializing a host database', async () => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('DB_HOST', '');
  vi.resetModules();

  const owner = await import('./index');

  expect(owner.createTaskModule).toBeTypeOf('function');
}, 30_000); // Cold composition-graph transforms can exceed the unit-test default under CI load.

it('constructs the mobile Task binding reader without a host database', async () => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('DB_HOST', '');
  vi.resetModules();

  const mobile = await import('./mobile/index');
  expect(mobile.createTaskPowerSyncGoalOutboxDispatcher).toBeTypeOf('function');
  expect(mobile.createTaskPowerSyncGoalOutboxRuntime).toBeTypeOf('function');
  const { PowerSyncTaskBindingReadPort } = mobile;
  const db = { get: vi.fn(), getAll: vi.fn(), getOptional: vi.fn(), execute: vi.fn() };
  const reader = new PowerSyncTaskBindingReadPort(db, { getUserTimeContext: vi.fn() });

  expect(reader.checkActiveTaskBindings).toBeTypeOf('function');
}, 30_000);
