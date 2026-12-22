import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllEnvs());

it('loads the Notification mobile seam without host database or Node-only adapters', async () => {
  vi.stubEnv('DATABASE_URL', '');
  vi.stubEnv('DB_HOST', '');
  vi.resetModules();

  const mobile = await import('./mobile');

  expect(mobile.createNotificationModule).toBeTypeOf('function');
  expect(mobile.createNotificationPowerSyncRepositories).toBeTypeOf('function');
  expect(mobile.createNotificationDurableRuntime).toBeTypeOf('function');
  expect(mobile.createNotificationScheduleNotificationPort).toBeTypeOf('function');
  expect(mobile.NotificationController).toBeTypeOf('function');
  expect(Object.keys(mobile)).not.toContain('createNotificationPrismaRepositories');
}, 30_000);
