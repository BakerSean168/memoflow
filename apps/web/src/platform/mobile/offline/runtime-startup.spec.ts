import { describe, it, vi, expect } from 'vitest';
const mocks = vi.hoisted(() => ({
  close: vi.fn(async () => {}),
  init: vi.fn(async () => {}),
  create: vi.fn(),
  start: vi.fn(async () => {}),
  dispose: vi.fn(async () => {}),
}));
vi.mock('@powersync/capacitor', () => ({
  PowerSyncDatabase: class {
    async getOptional() {
      return null;
    }
    init = mocks.init;
    close = mocks.close;
  },
}));
vi.mock('@memoflow/powersync-schema', () => ({ PowerSyncAppSchema: { tables: [] } }));
vi.mock('./db-filename', async (original) => ({
  ...(await original<typeof import('./db-filename')>()),
  mobileDatabaseFilename: async () => 'review-isolated.sqlite',
}));
vi.mock('@memoflow/task/mobile', () => ({
  createTaskPowerSyncRepositories: () => ({
    taskPlanRepository: {},
    taskOccurrenceRepository: {},
    taskWriteTransactionRunner: {},
  }),
  createTaskRuntimeContribution: () => ({}),
  createTaskModule: () => {
    mocks.create();
    return { start: mocks.start, dispose: mocks.dispose };
  },
}));
import { initMobileTaskOffline, shutdownMobileTaskOffline } from './runtime';
describe('mobile startup rollback', () => {
  it.each(['init', 'create', 'start'] as const)(
    'closes acquired resources when %s fails and permits another attempt',
    async (stage) => {
      vi.clearAllMocks();
      const failure = new Error(stage + ' failed');
      mocks[stage].mockImplementationOnce(() => {
        throw failure;
      });
      const options = {
        runtime: {
          mode: 'bundled',
          selection: { kind: 'guest', baseUrl: null },
          authBaseUrl: 'https://test.local',
        } as never,
        getIdentityId: () => 'IdentityId_550e8400-e29b-41d4-a716-446655440001',
      };
      await expect(initMobileTaskOffline(options)).rejects.toBe(failure);
      await shutdownMobileTaskOffline();
      expect(mocks.close).toHaveBeenCalledTimes(1);
      expect(mocks.dispose).toHaveBeenCalledTimes(stage === 'start' ? 1 : 0);
      mocks.start.mockRejectedValueOnce(failure);
      await expect(initMobileTaskOffline(options)).rejects.toBe(failure);
      expect(mocks.close).toHaveBeenCalledTimes(2);
    },
  );
  it('preserves the startup error when rollback also fails', async () => {
    vi.clearAllMocks();
    const failure = new Error('start failed');
    mocks.start.mockRejectedValueOnce(failure);
    mocks.dispose.mockRejectedValueOnce(new Error('dispose failed'));
    await expect(
      initMobileTaskOffline({
        runtime: {
          mode: 'bundled',
          selection: { kind: 'guest', baseUrl: null },
          authBaseUrl: 'https://test.local',
        } as never,
        getIdentityId: () => 'IdentityId_550e8400-e29b-41d4-a716-446655440001',
      }),
    ).rejects.toBe(failure);
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });
});
