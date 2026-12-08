import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@memoflow/database';

const mocks = vi.hoisted(() => {
  const runtimeContextStore = { tag: 'runtime-context' };
  const overrideNotifier = vi.fn();
  const scheduleNotifier = vi.fn();
  const commandPort = { tag: 'routine-command-port' };
  const queryPort = { tag: 'routine-query-port' };
  const portableCapability = { tag: 'routine-portable-capability' };
  const notificationAttentionReader = vi.fn();
  const repositories = {
    routineProfileStore: {
      tag: 'profile-store',
      listDefinitions: vi.fn().mockResolvedValue([]),
    },
    routinePreferencesStore: { tag: 'preferences-store' },
    routineTemporaryOverrideStore: { tag: 'override-store' },
    protocolSessionStore: { tag: 'protocol-store' },
    routineOccurrenceTruthStore: { tag: 'occurrence-store' },
  };
  return {
    runtimeContextStore,
    overrideNotifier,
    scheduleNotifier,
    commandPort,
    queryPort,
    portableCapability,
    notificationAttentionReader,
    createRoutineNotificationAttentionReader: vi.fn(() => notificationAttentionReader),
    repositories,
    createRoutinePrismaRepositories: vi.fn(() => repositories),
    createRoutinePortableCapability: vi.fn(() => portableCapability),
    createInMemoryRoutineRuntimeContextStore: vi.fn(() => runtimeContextStore),
    createRoutineOverrideChangedNotifier: vi.fn(() => overrideNotifier),
    createRoutineScheduleChangedNotifier: vi.fn(() => scheduleNotifier),
    createRoutineCoachCommandService: vi.fn(() => commandPort),
    createRoutineConfigurationQueryService: vi.fn(() => queryPort),
  };
});

vi.mock('@memoflow/routine', () => ({
  createRoutinePrismaRepositories: mocks.createRoutinePrismaRepositories,
  createRoutinePortableCapability: mocks.createRoutinePortableCapability,
  createRoutineNotificationAttentionReader: mocks.createRoutineNotificationAttentionReader,
}));

vi.mock('@memoflow/routine/routine-runtime', () => ({
  createInMemoryRoutineRuntimeContextStore: mocks.createInMemoryRoutineRuntimeContextStore,
  createRoutineOverrideChangedNotifier: mocks.createRoutineOverrideChangedNotifier,
  createRoutineScheduleChangedNotifier: mocks.createRoutineScheduleChangedNotifier,
  createRoutineCoachCommandService: mocks.createRoutineCoachCommandService,
  createRoutineConfigurationQueryService: mocks.createRoutineConfigurationQueryService,
}));

import { composeRoutine } from './compose-routine';

const fakeDb = {} as PrismaClient;

describe('composeRoutine', () => {
  beforeEach(() => vi.clearAllMocks());

  it('composes only canonical Routine owner stores and returns the owner command port', () => {
    const composed = composeRoutine({ db: fakeDb });

    expect(mocks.createRoutinePrismaRepositories).toHaveBeenCalledWith(fakeDb);
    expect(mocks.createInMemoryRoutineRuntimeContextStore).toHaveBeenCalledTimes(1);
    expect(mocks.createRoutineCoachCommandService).toHaveBeenCalledWith(
      expect.objectContaining({
        routineProfileStore: mocks.repositories.routineProfileStore,
        routinePreferencesStore: mocks.repositories.routinePreferencesStore,
        runtimeContextStore: mocks.runtimeContextStore,
        temporaryOverrideStore: mocks.repositories.routineTemporaryOverrideStore,
        occurrenceTruthStore: mocks.repositories.routineOccurrenceTruthStore,
        protocolSessionStore: mocks.repositories.protocolSessionStore,
        onOverrideChanged: mocks.overrideNotifier,
        onScheduleChanged: mocks.scheduleNotifier,
      }),
    );
    expect(mocks.createRoutineConfigurationQueryService).toHaveBeenCalledWith({
      occurrenceTruthStore: mocks.repositories.routineOccurrenceTruthStore,
      routineProfileStore: mocks.repositories.routineProfileStore,
      routinePreferencesStore: mocks.repositories.routinePreferencesStore,
      runtimeContextStore: mocks.runtimeContextStore,
      temporaryOverrideStore: mocks.repositories.routineTemporaryOverrideStore,
      localRuntimeAvailable: false,
    });
    expect(mocks.createRoutinePortableCapability).toHaveBeenCalledWith(mocks.repositories);
    expect(mocks.createRoutineNotificationAttentionReader).toHaveBeenCalledWith({
      routineProfileStore: mocks.repositories.routineProfileStore,
      occurrenceTruthStore: mocks.repositories.routineOccurrenceTruthStore,
      temporaryOverrideStore: mocks.repositories.routineTemporaryOverrideStore,
    });
    expect(composed).toEqual({
      routineCommandPort: mocks.commandPort,
      routineQueryPort: mocks.queryPort,
      portableCapability: mocks.portableCapability,
      notificationAttentionReader: mocks.notificationAttentionReader,
    });
  });

  it('delegates global-gate reconciliation to the command service exactly once', () => {
    composeRoutine({ db: fakeDb });
    const options = mocks.createRoutineCoachCommandService.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;

    expect(options.onScheduleChanged).toBe(mocks.scheduleNotifier);
    expect(options).not.toHaveProperty('onGlobalEnabledChanged');
    expect(mocks.repositories.routineProfileStore.listDefinitions).not.toHaveBeenCalled();
    expect(mocks.scheduleNotifier).not.toHaveBeenCalled();
  });

  it('does not expose a transport module, legacy repositories, or schedule source aliases', () => {
    const composed = composeRoutine({ db: fakeDb }) as Record<string, unknown>;
    expect(composed).not.toHaveProperty('module');
    expect(composed).not.toHaveProperty('applicationPort');
    expect(composed).not.toHaveProperty('repositories');
    expect(composed).not.toHaveProperty('scheduleExecutionSource');
    expect(composed).not.toHaveProperty('scheduleProjectionSource');
  });
});
