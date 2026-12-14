import { describe, expect, it, vi } from 'vitest';
import { createRecurrenceEngine } from '@memoflow/time';
import {
  ProfileMembership,
  RoutineDefinition,
  RoutineProfile,
  createElapsedTrigger,
  createTemporaryOverride,
  createWallClockTrigger,
} from '../../domain/routine';
import type {
  RoutineProfileStore,
  RoutinePreferencesStore,
  RoutineRuntimeContextStore,
  RoutineTemporaryOverrideStore,
} from '../../domain/ports';
import { createRoutineScheduleProjectionSource } from '../../infrastructure/routine-schedule/routine-schedule-projection-source';
import { createRoutineConfigurationQueryService } from './routine-configuration-query.service';

describe('RoutineConfigurationQueryService', () => {
  it('projects only canonical owner DTOs for the configuration center', async () => {
    const now = new Date('2026-09-21T08:00:00.000Z');
    const routine = RoutineDefinition.create({
      id: 'routine-1',
      identityId: 'identity-1',
      name: 'Stand',
      description: 'Move',
      trigger: createElapsedTrigger({
        durationMs: 3_000_000,
        anchor: 'last-satisfied',
      }),
      now,
    });
    const profile = RoutineProfile.create({
      id: 'profile-1',
      identityId: 'identity-1',
      name: 'Work',
      now,
    });
    const membership = ProfileMembership.create({
      identityId: 'identity-1',
      profileId: profile.id,
      routineId: routine.id,
      now,
    });
    const override = createTemporaryOverride({
      snoozeUntil: now.getTime() + 60_000,
      expiresAt: now.getTime() + 60_000,
      reason: 'test',
      source: 'user',
    });

    const routineProfileStore = {
      listDefinitions: vi.fn().mockResolvedValue([routine]),
      listProfiles: vi.fn().mockResolvedValue([profile]),
      listMembershipsForRoutines: vi.fn().mockResolvedValue([membership]),
    } as unknown as RoutineProfileStore;
    const runtimeContextStore = {
      get: vi.fn().mockReturnValue({ activeProfileIds: [profile.id] }),
    } as unknown as RoutineRuntimeContextStore;
    const temporaryOverrideStore = {
      findRoutineTemporaryOverride: vi.fn().mockResolvedValue(override),
    } as unknown as RoutineTemporaryOverrideStore;

    const query = createRoutineConfigurationQueryService({
      routineProfileStore,
      runtimeContextStore,
      temporaryOverrideStore,
      localRuntimeAvailable: true,
    });
    const snapshot = await query.getConfigurationSnapshot('identity-1');

    expect(snapshot.definitions).toEqual([
      expect.objectContaining({
        id: 'routine-1',
        name: 'Stand',
        enabled: true,
        version: 1,
        trigger: expect.objectContaining({ type: 'Elapsed', durationMs: 3_000_000 }),
      }),
    ]);
    expect(snapshot.profiles).toEqual([
      expect.objectContaining({ id: 'profile-1', name: 'Work', active: true }),
    ]);
    expect(snapshot.memberships).toEqual([
      expect.objectContaining({ routineId: 'routine-1', profileId: 'profile-1', enabled: true }),
    ]);
    expect(snapshot.preferences).toEqual({ globalEnabled: true, version: 0 });
    expect(snapshot.runtimeContext).toEqual({ activeProfileIds: ['profile-1'] });
    expect(snapshot.capabilities).toEqual({ localRuntime: true });
    expect(snapshot.overrides).toEqual([
      expect.objectContaining({ routineId: 'routine-1', reason: 'test', source: 'user' }),
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('identity-1');

    expect(routineProfileStore.listMembershipsForRoutines).toHaveBeenCalledWith({
      identityId: 'identity-1',
      routineIds: ['routine-1'],
    });
    expect(temporaryOverrideStore.findRoutineTemporaryOverride).toHaveBeenCalledWith({
      identityId: 'identity-1',
      routineId: 'routine-1',
    });
  });

  it('projects bounded sorted canonical WallClock occurrences for Home and Planner', async () => {
    const now = new Date('2026-09-21T00:00:00.000Z');
    const routine = RoutineDefinition.create({
      id: 'routine-wall-clock',
      identityId: 'identity-1',
      name: 'Drink water',
      description: 'Hydrate',
      trigger: createWallClockTrigger({
        localTime: '09:30',
        timeZone: 'Asia/Shanghai',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      now,
    });
    const routineProfileStore = {
      listDefinitions: vi.fn().mockResolvedValue([routine]),
      listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
      findProfilesByIds: vi.fn().mockResolvedValue([]),
    } as unknown as RoutineProfileStore;
    const runtimeContextStore = { get: vi.fn() } as unknown as RoutineRuntimeContextStore;
    const temporaryOverrideStore = {
      findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
    } as unknown as RoutineTemporaryOverrideStore;
    const query = createRoutineConfigurationQueryService({
      routineProfileStore,
      runtimeContextStore,
      temporaryOverrideStore,
    });

    const start = Date.parse('2026-09-21T00:00:00.000Z');
    const end = Date.parse('2026-09-22T23:59:59.999Z');
    const result = await query.getUpcomingOccurrences('identity-1', { start, end, limit: 10 });

    expect(result.occurrences).toEqual([
      expect.objectContaining({
        identityId: 'identity-1',
        routineId: 'routine-wall-clock',
        title: 'Drink water',
        occurrenceAt: Date.parse('2026-09-21T01:30:00.000Z'),
        editable: false,
      }),
      expect.objectContaining({
        occurrenceAt: Date.parse('2026-09-22T01:30:00.000Z'),
        editable: false,
      }),
    ]);
    expect(result.occurrences[0]?.occurrenceKey).toBe(
      `routine:routine-wall-clock:oc:${Date.parse('2026-09-21T01:30:00.000Z')}`,
    );
  });
  it('marks WallClock instants before now as overdue and future instants as scheduled', async () => {
    const now = new Date('2026-09-21T10:00:00.000Z');
    const routine = RoutineDefinition.create({
      id: 'routine-overdue',
      identityId: 'identity-1',
      name: 'Lunch walk',
      trigger: createWallClockTrigger({
        localTime: '09:30',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      now: new Date('2026-09-21T00:00:00Z'),
    });
    const query = createRoutineConfigurationQueryService({
      routineProfileStore: {
        listDefinitions: vi.fn().mockResolvedValue([routine]),
        listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
        findProfilesByIds: vi.fn().mockResolvedValue([]),
      } as unknown as RoutineProfileStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {
        findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
      } as unknown as RoutineTemporaryOverrideStore,
      now: () => now.getTime(),
    });

    const result = await query.getUpcomingOccurrences('identity-1', {
      start: Date.parse('2026-09-21T00:00:00.000Z'),
      end: Date.parse('2026-09-22T23:59:59.999Z'),
      limit: 10,
    });

    expect(result.occurrences).toEqual([
      expect.objectContaining({
        occurrenceAt: Date.parse('2026-09-21T09:30:00.000Z'),
        timingStatus: 'overdue',
      }),
      expect.objectContaining({
        occurrenceAt: Date.parse('2026-09-22T09:30:00.000Z'),
        timingStatus: 'scheduled',
      }),
    ]);
  });

  it.each(['Satisfied', 'Skipped'] as const)(
    'excludes %s WallClock facts and pre-activation history without includeElapsed',
    async (resolutionState) => {
      const routine = RoutineDefinition.create({
        id: 'resolved',
        identityId: 'identity-1',
        name: 'Daily',
        trigger: createWallClockTrigger({
          localTime: '09:00',
          timeZone: 'UTC',
          recurrence: { startDate: '2026-09-20', frequency: 'daily', interval: 1 },
        }),
        now: new Date('2026-09-21T00:00:00Z'),
      });
      const query = createRoutineConfigurationQueryService({
        routineProfileStore: {
          listDefinitions: vi.fn().mockResolvedValue([routine]),
          listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
          findProfilesByIds: vi.fn().mockResolvedValue([]),
        } as unknown as RoutineProfileStore,
        runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
        temporaryOverrideStore: {
          findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
        } as unknown as RoutineTemporaryOverrideStore,
        occurrenceTruthStore: {
          listOccurrences: vi.fn().mockResolvedValue([
            {
              routineId: 'resolved',
              occurrenceKey: `routine:resolved:oc:${Date.parse('2026-09-21T09:00:00Z')}`,
              resolutionState,
            },
          ]),
        } as unknown as import('../../domain/ports').RoutineOccurrenceTruthStore,
        now: () => Date.parse('2026-09-21T10:00:00Z'),
      });
      const result = await query.getUpcomingOccurrences('identity-1', {
        start: Date.parse('2026-09-20T00:00:00Z'),
        end: Date.parse('2026-09-22T23:59:59Z'),
        limit: 1,
      });
      expect(result.occurrences).toEqual([
        expect.objectContaining({ occurrenceAt: Date.parse('2026-09-22T09:00:00Z') }),
      ]);
    },
  );

  it('previews the exact occurrence key and runAt the durable trigger will use', async () => {
    const now = new Date('2026-09-21T00:00:00.000Z');
    const routine = RoutineDefinition.create({
      id: 'routine-consistent',
      identityId: 'identity-1',
      name: 'Drink water',
      trigger: createWallClockTrigger({
        localTime: '09:30',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      now,
    });
    const query = createRoutineConfigurationQueryService({
      routineProfileStore: {
        listDefinitions: vi.fn().mockResolvedValue([routine]),
        listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
        findProfilesByIds: vi.fn().mockResolvedValue([]),
      } as unknown as RoutineProfileStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {
        findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
      } as unknown as RoutineTemporaryOverrideStore,
      now: () => now.getTime(),
    });
    const projection = createRoutineScheduleProjectionSource({
      reader: {
        readRoutineScheduleSnapshot: vi.fn().mockResolvedValue({
          definition: routine,
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: null,
        }),
        listRoutineRefs: vi.fn().mockResolvedValue([]),
      },
      recurrenceEngine: createRecurrenceEngine(),
      now: () => now.getTime(),
    });

    const preview = await query.getUpcomingOccurrences('identity-1', {
      start: now.getTime(),
      end: now.getTime() + 86_400_000 - 1,
      limit: 10,
    });
    const plan = await projection.buildRoutinePlan(routine.id, 'identity-1');
    const intent = plan.desired[0]!;

    expect(preview.occurrences[0]).toMatchObject({
      occurrenceKey: intent.payload.occurrenceKey,
      occurrenceAt: intent.runAt,
    });
  });

  it('mixes WallClock with one canonical Elapsed next occurrence and retains an open overdue reminder', async () => {
    const now = new Date('2026-09-21T00:00:00Z');
    const elapsed = RoutineDefinition.create({
      id: 'elapsed',
      identityId: 'identity-1',
      name: 'Stand',
      trigger: createElapsedTrigger({ durationMs: 60_000, anchor: 'last-satisfied' }),
      now,
    });
    const wall = RoutineDefinition.create({
      id: 'wall',
      identityId: 'identity-1',
      name: 'Water',
      now,
      trigger: createWallClockTrigger({
        localTime: '09:30',
        timeZone: 'UTC',
        recurrence: { startDate: '2026-09-21', frequency: 'daily' },
      }),
    });
    let queryNow = now.getTime();
    const listOccurrences = vi.fn().mockResolvedValue([]);
    const findRoutineTemporaryOverride = vi.fn().mockResolvedValue(null);
    const query = createRoutineConfigurationQueryService({
      routineProfileStore: {
        listDefinitions: vi.fn().mockResolvedValue([wall, elapsed]),
        listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
        findProfilesByIds: vi.fn().mockResolvedValue([]),
      } as unknown as RoutineProfileStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {
        findRoutineTemporaryOverride,
      } as unknown as RoutineTemporaryOverrideStore,
      now: () => queryNow,
      occurrenceTruthStore: {
        listOccurrences,
      } as unknown as import('../../domain/ports').RoutineOccurrenceTruthStore,
    });
    const range = {
      start: now.getTime(),
      end: now.getTime() + 86_400_000 - 1,
      limit: 100,
      includeElapsed: true,
    };
    const result = await query.getUpcomingOccurrences('identity-1', range);
    expect(result.occurrences.map((item) => item.routineId)).toEqual(['elapsed', 'wall']);
    expect(result.occurrences[0]).toMatchObject({
      intervalMs: 60_000,
      occurrenceAt: now.getTime() + 60_000,
      timingStatus: 'scheduled',
    });
    const key = result.occurrences[0]!.occurrenceKey;
    expect(
      (await query.getUpcomingOccurrences('identity-1', range)).occurrences[0]!.occurrenceKey,
    ).toBe(key);

    queryNow += 120_000;
    const due = await query.getUpcomingOccurrences('identity-1', {
      ...range,
      start: now.getTime() + 120_000,
    });
    expect(due.occurrences.find((item) => item.routineId === 'elapsed')).toMatchObject({
      occurrenceKey: key,
      timingStatus: 'due',
    });

    queryNow += 120_000;
    listOccurrences.mockResolvedValue([
      {
        routineId: 'elapsed',
        occurrenceKey: key,
        triggerKind: 'Elapsed',
        resolutionState: 'Open',
        scheduledFor: now.getTime() + 30_000,
        becameDueAt: now.getTime() + 60_000,
      },
    ]);
    const overdue = await query.getUpcomingOccurrences('identity-1', {
      ...range,
      start: now.getTime() + 120_000,
    });
    expect(overdue.occurrences[0]).toMatchObject({
      occurrenceKey: key,
      timingStatus: 'awaiting-completion',
      occurrenceAt: now.getTime() + 60_000,
    });
    const snoozeUntil = queryNow + 60_000;
    findRoutineTemporaryOverride.mockResolvedValue({ snoozeUntil });
    const snoozed = await query.getUpcomingOccurrences('identity-1', range);
    expect(snoozed.occurrences[0]).toMatchObject({
      occurrenceKey: key,
      timingStatus: 'scheduled',
      occurrenceAt: snoozeUntil,
    });

    queryNow = snoozeUntil;
    const resumed = await query.getUpcomingOccurrences('identity-1', range);
    expect(resumed.occurrences[0]).toMatchObject({
      occurrenceKey: key,
      timingStatus: 'awaiting-completion',
      occurrenceAt: now.getTime() + 60_000,
    });
    const planner = await query.getUpcomingOccurrences('identity-1', {
      ...range,
      includeElapsed: false,
    });
    expect(planner.occurrences.map((item) => item.routineId)).toEqual(['wall']);
  });

  it('ignores Open facts from a previous trigger type or schedule revision in Elapsed preview', async () => {
    const now = new Date('2026-09-21T00:00:00Z');
    const elapsed = RoutineDefinition.create({
      id: 'elapsed',
      identityId: 'identity-1',
      name: 'Stand',
      trigger: createElapsedTrigger({ durationMs: 60_000, anchor: 'last-satisfied' }),
      now,
    });
    const listOccurrences = vi.fn().mockResolvedValue([]);
    const query = createRoutineConfigurationQueryService({
      routineProfileStore: {
        listDefinitions: vi.fn().mockResolvedValue([elapsed]),
        listMembershipsForRoutines: vi.fn().mockResolvedValue([]),
        findProfilesByIds: vi.fn().mockResolvedValue([]),
      } as unknown as RoutineProfileStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {
        findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
      } as unknown as RoutineTemporaryOverrideStore,
      now: () => now.getTime(),
      occurrenceTruthStore: {
        listOccurrences,
      } as unknown as import('../../domain/ports').RoutineOccurrenceTruthStore,
    });
    const range = {
      start: now.getTime(),
      end: now.getTime() + 86_400_000 - 1,
      limit: 100,
      includeElapsed: true,
    };
    const canonical = (await query.getUpcomingOccurrences('identity-1', range)).occurrences[0]!;

    // History from before the trigger edit: a WallClock Open and an Elapsed
    // Open minted under the old interval's schedule revision, both overdue.
    listOccurrences.mockResolvedValue([
      {
        routineId: 'elapsed',
        occurrenceKey: 'routine:elapsed:wall-clock:2026-09-20T09:30:00.000Z',
        triggerKind: 'WallClock',
        resolutionState: 'Open',
        scheduledFor: now.getTime() - 86_400_000,
        becameDueAt: now.getTime() - 86_400_000,
      },
      {
        routineId: 'elapsed',
        occurrenceKey: 'routine:elapsed:elapsed:revision-old-interval:activation-0:1',
        triggerKind: 'Elapsed',
        resolutionState: 'Open',
        scheduledFor: null,
        becameDueAt: now.getTime() - 3_600_000,
      },
    ]);
    const preview = (await query.getUpcomingOccurrences('identity-1', range)).occurrences[0]!;
    expect(preview.occurrenceKey).toBe(canonical.occurrenceKey);
    expect(preview.timingStatus).toBe('scheduled');
    expect(preview.occurrenceAt).toBe(now.getTime() + 60_000);
  });

  it('returns no upcoming occurrences when the global Routine gate is disabled', async () => {
    const routineProfileStore = {
      listDefinitions: vi.fn(),
    } as unknown as RoutineProfileStore;
    const routinePreferencesStore = {
      find: vi.fn().mockResolvedValue({ globalEnabled: false, version: 2 }),
    } as unknown as RoutinePreferencesStore;
    const query = createRoutineConfigurationQueryService({
      routineProfileStore,
      routinePreferencesStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {} as RoutineTemporaryOverrideStore,
    });

    const result = await query.getUpcomingOccurrences('identity-1', {
      start: Date.parse('2026-09-21T00:00:00.000Z'),
      end: Date.parse('2026-09-22T23:59:59.999Z'),
      limit: 10,
    });

    expect(result.occurrences).toEqual([]);
    expect(routineProfileStore.listDefinitions).not.toHaveBeenCalled();
  });

  it('suppresses WallClock owner reads when every durable Profile/Membership path is gated off', async () => {
    const now = new Date('2026-09-21T00:00:00.000Z');
    const routine = RoutineDefinition.create({
      id: 'routine-profiled',
      identityId: 'identity-1',
      name: 'Work break',
      trigger: createWallClockTrigger({
        localTime: '09:30',
        timeZone: 'Asia/Shanghai',
        recurrence: { startDate: '2026-09-21', frequency: 'daily', interval: 1 },
      }),
      now,
    });
    const profile = RoutineProfile.create({
      id: 'profile-disabled',
      identityId: 'identity-1',
      name: 'Work',
      enabled: false,
      now,
    });
    const membership = ProfileMembership.create({
      identityId: 'identity-1',
      profileId: profile.id,
      routineId: routine.id,
      now,
    });
    const routineProfileStore = {
      listDefinitions: vi.fn().mockResolvedValue([routine]),
      listMembershipsForRoutines: vi.fn().mockResolvedValue([membership]),
      findProfilesByIds: vi.fn().mockResolvedValue([profile]),
    } as unknown as RoutineProfileStore;
    const query = createRoutineConfigurationQueryService({
      routineProfileStore,
      runtimeContextStore: { get: vi.fn() } as unknown as RoutineRuntimeContextStore,
      temporaryOverrideStore: {
        findRoutineTemporaryOverride: vi.fn().mockResolvedValue(null),
      } as unknown as RoutineTemporaryOverrideStore,
    });

    const result = await query.getUpcomingOccurrences('identity-1', {
      start: Date.parse('2026-09-21T00:00:00.000Z'),
      end: Date.parse('2026-09-22T23:59:59.999Z'),
      limit: 10,
    });

    expect(result.occurrences).toEqual([]);
  });
});
