import { describe, expect, it, vi } from 'vitest';
import {
  createElapsedTrigger,
  ProfileMembership,
  RoutineDefinition,
  RoutinePreferences,
  RoutineProfile,
} from '../../domain/routine';
import { createInMemoryProtocolSessionStore } from '../../runtime/protocol';
import type {
  RoutineOccurrenceTruthStore,
  RoutinePreferencesStore,
  RoutineProfileStore,
  RoutineTemporaryOverrideStore,
} from '../../domain/ports';
import { createInMemoryRoutineRuntimeContextStore } from '../../runtime/routine-runtime-context';
import { createRoutineNotificationAttentionReader } from './routine-notification-owner-command.adapter';
import { createRoutineCoachCommandService } from './routine-coach-command.service';

function profileStore(): RoutineProfileStore {
  const definitions = new Map<string, RoutineDefinition>();
  const profiles = new Map<string, RoutineProfile>();
  const membershipRows = new Map<string, ProfileMembership>();
  return {
    upsertDefinition: vi.fn(async (value) => {
      definitions.set(value.id, value);
    }),
    updateDefinition: vi.fn(async ({ definition }) => {
      definitions.set(definition.id, definition);
    }),
    createDefinitionWithMemberships: vi.fn(async ({ definition, memberships: nextMemberships }) => {
      definitions.set(definition.id, definition);
      for (const membership of nextMemberships) {
        membershipRows.set(
          `${membership.identityId}:${membership.profileId}:${membership.routineId}`,
          membership,
        );
      }
    }),
    findDefinition: vi.fn(async ({ identityId, routineId }) => {
      const definition = definitions.get(routineId);
      return definition?.identityId === identityId ? definition : null;
    }),
    listDefinitions: vi.fn(async ({ identityId }) =>
      [...definitions.values()].filter((definition) => definition.identityId === identityId),
    ),
    deleteDefinition: vi.fn(async ({ routineId }) => {
      definitions.delete(routineId);
    }),
    upsertProfile: vi.fn(async (value) => {
      profiles.set(value.id, value);
    }),
    updateProfile: vi.fn(async ({ profile }) => {
      profiles.set(profile.id, profile);
    }),
    findProfile: vi.fn(async ({ identityId, profileId }) => {
      const profile = profiles.get(profileId);
      return profile?.identityId === identityId ? profile : null;
    }),
    listProfiles: vi.fn(async () => [...profiles.values()]),
    findProfilesByIds: vi.fn(async ({ identityId, profileIds }) =>
      profileIds.flatMap((id) => {
        const profile = profiles.get(id);
        return profile?.identityId === identityId ? [profile] : [];
      }),
    ),
    deleteProfile: vi.fn(async ({ profileId }) => {
      profiles.delete(profileId);
    }),
    upsertMembership: vi.fn(async (value) => {
      membershipRows.set(`${value.identityId}:${value.profileId}:${value.routineId}`, value);
    }),
    listMembershipsForRoutine: vi.fn(async ({ identityId, routineId }) =>
      [...membershipRows.values()].filter(
        (membership) => membership.identityId === identityId && membership.routineId === routineId,
      ),
    ),
    listMembershipsForRoutines: vi.fn(async ({ identityId, routineIds }) =>
      [...membershipRows.values()].filter(
        (membership) =>
          membership.identityId === identityId && routineIds.includes(membership.routineId),
      ),
    ),
    listMembershipsForProfile: vi.fn(async ({ identityId, profileId }) =>
      [...membershipRows.values()].filter(
        (membership) => membership.identityId === identityId && membership.profileId === profileId,
      ),
    ),
    deleteMembership: vi.fn(async ({ identityId, profileId, routineId }) => {
      membershipRows.delete(`${identityId}:${profileId}:${routineId}`);
    }),
    replaceRoutineMemberships: vi.fn(async ({ identityId, routineId, memberships }) => {
      for (const [key, membership] of membershipRows) {
        if (membership.identityId === identityId && membership.routineId === routineId) {
          membershipRows.delete(key);
        }
      }
      for (const membership of memberships) {
        membershipRows.set(
          `${membership.identityId}:${membership.profileId}:${membership.routineId}`,
          membership,
        );
      }
    }),
  };
}

function preferencesStore(): RoutinePreferencesStore & {
  current: { value: RoutinePreferences | null };
} {
  const current: { value: RoutinePreferences | null } = { value: null };
  return {
    current,
    find: vi.fn(async () =>
      current.value ? RoutinePreferences.load(current.value.snapshot()) : null,
    ),
    create: vi.fn(async ({ preferences }) => {
      if (current.value) throw new Error('Routine preferences already exist');
      current.value = RoutinePreferences.load(preferences.snapshot());
    }),
    update: vi.fn(async ({ preferences, expectedVersion }) => {
      if (!current.value || current.value.version !== expectedVersion) {
        throw new Error('Routine preferences version conflict');
      }
      current.value = RoutinePreferences.load(preferences.snapshot());
    }),
  };
}

function occurrenceTruthStore(): RoutineOccurrenceTruthStore {
  return {
    ensureOpenOccurrence: vi.fn(),
    findOccurrence: vi.fn(),
    resolveOccurrence: vi.fn(),
    applyInteraction: vi.fn(),
    listInteractions: vi.fn(async () => []),
    listOccurrences: vi.fn(async () => []),
  };
}

function overrideStore(): RoutineTemporaryOverrideStore & { current: Map<string, unknown> } {
  const current = new Map<string, unknown>();
  return {
    current,
    findRoutineTemporaryOverride: vi.fn(async () => null),
    setRoutineTemporaryOverride: vi.fn(async ({ identityId, routineId, override }) => {
      current.set(`${identityId}:${routineId}`, override);
    }),
    clearRoutineTemporaryOverride: vi.fn(async ({ identityId, routineId }) => {
      current.delete(`${identityId}:${routineId}`);
    }),
  };
}

describe('RoutineCoachCommandService', () => {
  it('updates the identity-scoped global Routine gate without rewriting child state', async () => {
    const profiles = profileStore();
    const routine = RoutineDefinition.create({
      id: 'r-1',
      identityId: 'i-1',
      name: 'Move',
      enabled: true,
    });
    const secondRoutine = RoutineDefinition.create({
      id: 'r-2',
      identityId: 'i-1',
      name: 'Drink water',
      enabled: true,
    });
    await profiles.upsertDefinition(routine);
    await profiles.upsertDefinition(secondRoutine);
    const preferences = preferencesStore();
    const scheduleChanged = vi.fn();
    const globalChanged = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      routinePreferencesStore: preferences,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onScheduleChanged: scheduleChanged,
      onGlobalEnabledChanged: globalChanged,
      now: () => 1_000,
    });

    await expect(
      service.updatePreferences({
        identityId: 'i-1',
        globalEnabled: false,
        expectedVersion: 0,
      }),
    ).resolves.toEqual({
      identityId: 'i-1',
      globalEnabled: false,
      version: 1,
    });

    expect(preferences.current.value?.globalEnabled).toBe(false);
    expect(routine.enabled).toBe(true);
    expect(globalChanged).toHaveBeenCalledWith({
      identityId: 'i-1',
      globalEnabled: false,
    });
    expect(scheduleChanged).toHaveBeenCalledTimes(2);
    expect(scheduleChanged).toHaveBeenNthCalledWith(1, {
      identityId: 'i-1',
      routineId: 'r-1',
    });
    expect(scheduleChanged).toHaveBeenNthCalledWith(2, {
      identityId: 'i-1',
      routineId: 'r-2',
    });

    await expect(
      service.updatePreferences({
        identityId: 'i-1',
        globalEnabled: true,
        expectedVersion: 1,
      }),
    ).resolves.toEqual({
      identityId: 'i-1',
      globalEnabled: true,
      version: 2,
    });
    expect(routine.enabled).toBe(true);
    expect(secondRoutine.enabled).toBe(true);
    expect(scheduleChanged).toHaveBeenCalledTimes(4);
  });

  it('creates a canonical RoutineDefinition and memberships atomically', async () => {
    const profiles = profileStore();
    const now = 1_000;
    await profiles.upsertProfile(
      RoutineProfile.create({ id: 'work', identityId: 'i-1', name: 'Work' }),
    );
    await profiles.upsertProfile(
      RoutineProfile.create({ id: 'study', identityId: 'i-1', name: 'Study' }),
    );
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
    });

    const receipt = await service.createRoutine({
      identityId: 'i-1',
      name: 'Move',
      trigger: createElapsedTrigger({ durationMs: 50 * 60_000 }),
      profileIds: ['work', 'study'],
      at: now,
    });

    expect(receipt).toMatchObject({ identityId: 'i-1', name: 'Move', version: 1 });
    expect(
      await profiles.findDefinition({ identityId: 'i-1', routineId: receipt.routineId }),
    ).toMatchObject({
      id: receipt.routineId,
      trigger: expect.objectContaining({ type: 'Elapsed', durationMs: 50 * 60_000 }),
    });
    expect(
      (
        await profiles.listMembershipsForRoutine({
          identityId: 'i-1',
          routineId: receipt.routineId,
        })
      )
        .map((membership) => membership.profileId)
        .sort(),
    ).toEqual(['study', 'work']);
  });

  it('rejects duplicate and missing profiles before durable mutation', async () => {
    const profiles = profileStore();
    await profiles.upsertProfile(
      RoutineProfile.create({ id: 'work', identityId: 'i-1', name: 'Work' }),
    );
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
    });

    await expect(
      service.createRoutine({ identityId: 'i-1', name: 'Move', profileIds: ['work', 'work'] }),
    ).rejects.toThrow(/Duplicate Routine profile membership/);
    await expect(
      service.createRoutine({ identityId: 'i-1', name: 'Move', profileIds: ['missing'] }),
    ).rejects.toThrow(/profiles were not found/);
    expect(profiles.createDefinitionWithMemberships).not.toHaveBeenCalled();
  });

  it('rejects a profile belonging to another identity before durable mutation', async () => {
    const profiles = profileStore();
    await profiles.upsertProfile(
      RoutineProfile.create({ id: 'foreign', identityId: 'i-2', name: 'Foreign' }),
    );
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
    });

    await expect(
      service.createRoutine({ identityId: 'i-1', name: 'Move', profileIds: ['foreign'] }),
    ).rejects.toThrow(/profiles were not found/);
    expect(profiles.createDefinitionWithMemberships).not.toHaveBeenCalled();
  });

  it('withdraws reminders through the notification lifecycle port after deleting their source', async () => {
    const profiles = profileStore();
    const onRoutineDeleted = vi.fn(async ({ identityId, routineId }) => {
      expect(await profiles.findDefinition({ identityId, routineId })).toBeNull();
    });
    const truth = occurrenceTruthStore();
    const overrides = overrideStore();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrides,
      occurrenceTruthStore: truth,
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onRoutineDeleted,
    });
    const created = await service.createRoutine({ identityId: 'i-1', name: 'Move' });
    await service.deleteRoutine({ identityId: 'i-1', routineId: created.routineId });
    expect(onRoutineDeleted).toHaveBeenCalledWith({
      identityId: 'i-1',
      routineId: created.routineId,
    });
    const reader = createRoutineNotificationAttentionReader({
      routineProfileStore: profiles,
      occurrenceTruthStore: truth,
      temporaryOverrideStore: overrides,
    });
    const states = await reader({
      identityId: 'i-1',
      now: 100,
      notifications: [
        {
          id: 'n-1',
          actions: [
            {
              kind: 'owner-command',
              owner: { type: 'routine-occurrence', id: 'occ-1' },
              commandKey: 'routine.complete',
              input: { routineId: created.routineId, occurrenceKey: 'occ-1' },
            },
          ],
        },
      ] as never,
    });
    expect(states.get('n-1')).toMatchObject({
      sourceMissing: true,
      needsAction: false,
      nextAttentionAt: null,
    });
  });

  it('supports a Routine with no profile memberships', async () => {
    const profiles = profileStore();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
    });

    const receipt = await service.createRoutine({ identityId: 'i-1', name: 'Move' });
    expect(receipt.name).toBe('Move');
    expect(
      await profiles.listMembershipsForRoutine({ identityId: 'i-1', routineId: receipt.routineId }),
    ).toEqual([]);
  });

  it('notifies durable WallClock projection owners after definition and Profile gate changes', async () => {
    const profiles = profileStore();
    const work = RoutineProfile.create({ id: 'work', identityId: 'i-1', name: 'Work' });
    await profiles.upsertProfile(work);
    const scheduleChanged = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onScheduleChanged: scheduleChanged,
    });

    const created = await service.createRoutine({
      identityId: 'i-1',
      routineId: 'r-1',
      name: 'Move',
      profileIds: ['work'],
    });
    await service.updateRoutine({
      identityId: 'i-1',
      routineId: 'r-1',
      expectedVersion: created.version,
      enabled: false,
    });
    await service.updateProfile({
      identityId: 'i-1',
      profileId: 'work',
      expectedVersion: work.version,
      enabled: false,
    });

    expect(scheduleChanged).toHaveBeenCalledTimes(3);
    expect(scheduleChanged).toHaveBeenNthCalledWith(1, { identityId: 'i-1', routineId: 'r-1' });
    expect(scheduleChanged).toHaveBeenNthCalledWith(2, { identityId: 'i-1', routineId: 'r-1' });
    expect(scheduleChanged).toHaveBeenNthCalledWith(3, { identityId: 'i-1', routineId: 'r-1' });
  });

  it('activates a profile without mutating memberships and notifies the runtime', async () => {
    const profiles = profileStore();
    const profile = RoutineProfile.create({ id: 'work', identityId: 'i-1', name: 'Work' });
    await profiles.upsertProfile(profile);
    const runtimeContextStore = createInMemoryRoutineRuntimeContextStore();
    const profileActiveChanged = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore,
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      now: () => 1_000,
      onProfileActiveChanged: async (input) => {
        profileActiveChanged(input);
        expect(runtimeContextStore.get({ identityId: input.identityId })).toEqual({
          activeProfileIds: input.active ? ['work'] : [],
        });
      },
    });

    await expect(
      service.setProfileActive({ identityId: 'i-1', profileId: 'work', active: true }),
    ).resolves.toMatchObject({ profileId: 'work', active: true, version: 1 });
    expect(profile.enabled).toBe(true);
    expect(profile.version).toBe(1);
    expect(profiles.upsertProfile).toHaveBeenCalledTimes(1);
    expect(profileActiveChanged).toHaveBeenCalledWith({
      identityId: 'i-1',
      profileId: 'work',
      active: true,
    });
    expect(
      (await service.setProfileActive({ identityId: 'i-1', profileId: 'work', active: false }))
        .version,
    ).toBe(2);
    expect(profiles.replaceRoutineMemberships).not.toHaveBeenCalled();
  });

  it('persists an AI temporary override and emits only the owner-domain change callback', async () => {
    const profiles = profileStore();
    await profiles.upsertDefinition(
      RoutineDefinition.create({ id: 'r-1', identityId: 'i-1', name: 'Move' }),
    );
    const overrides = overrideStore();
    const changed = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profiles,
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrides,
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onOverrideChanged: changed,
    });

    const result = await service.setTemporaryOverride({
      identityId: 'i-1',
      routineId: 'r-1',
      suppressUntil: 2_000,
      expiresAt: 2_000,
      reason: 'focus for now',
    });
    expect(result.override?.source).toBe('ai');
    expect(changed).toHaveBeenCalledWith({ identityId: 'i-1', routineId: 'r-1' });
  });

  it('commits snooze product state through the occurrence truth transaction', async () => {
    const overrides = overrideStore();
    const truth = occurrenceTruthStore();
    vi.mocked(truth.findOccurrence).mockResolvedValue({
      id: 'o-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:active-usage:1',
      triggerKind: 'ActiveUsage',
      scheduledFor: 1_000 as never,
      becameDueAt: 1_000 as never,
      sourceRevision: '1',
      resolutionState: 'Open',
      resolvedAt: null,
      resolutionKind: null,
      resolutionReason: null,
    });
    vi.mocked(truth.applyInteraction).mockResolvedValue({
      interaction: {
        id: 'interaction-1',
        idempotencyKey: 'command-1',
        identityId: 'i-1',
        routineId: 'r-1',
        occurrenceKey: 'routine:r-1:active-usage:1',
        action: 'Snoozed',
        actedAt: 2_000 as never,
        responseLatencyMs: 1_000,
        snoozeDurationMs: 300_000,
        metadata: null,
      },
      occurrence: (await truth.findOccurrence({
        identityId: 'i-1',
        routineId: 'r-1',
        occurrenceKey: 'routine:r-1:active-usage:1',
      }))!,
      replayed: false,
      occurrenceTransitioned: false,
    });
    const changed = vi.fn();
    const responded = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrides,
      occurrenceTruthStore: truth,
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onOverrideChanged: changed,
      onOccurrenceResponded: responded,
      now: () => 2_000,
    });

    await service.respondToOccurrence({
      commandId: 'command-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:active-usage:1',
      action: 'snooze',
      snoozeDurationMs: 300_000,
    });

    expect(overrides.setRoutineTemporaryOverride).not.toHaveBeenCalled();
    expect(truth.applyInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: 'command-1',
        action: 'Snoozed',
        responseLatencyMs: 1_000,
        snoozeDurationMs: 300_000,
        temporaryOverride: expect.objectContaining({
          snoozeUntil: 302_000,
          expiresAt: 302_000,
          source: 'user',
        }),
      }),
    );
    // A snooze reports the duration it just committed, so a host re-arms the
    // intervention window for exactly as long as the durable override lasts.
    expect(responded).toHaveBeenCalledWith({
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:active-usage:1',
      triggerKind: 'ActiveUsage',
      action: 'snooze',
      at: 2_000,
      snoozeDurationMs: 300_000,
    });
    expect(changed).toHaveBeenCalledWith({ identityId: 'i-1', routineId: 'r-1' });
  });

  it('reconciles the Scheduler owner after a terminal Routine occurrence response', async () => {
    const truth = occurrenceTruthStore();
    const occurrence = {
      id: 'o-elapsed-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:elapsed:activation-1000:1',
      triggerKind: 'Elapsed' as const,
      scheduledFor: 61_000 as never,
      becameDueAt: 61_000 as never,
      sourceRevision: '1',
      resolutionState: 'Open' as const,
      resolvedAt: null,
      resolutionKind: null,
      resolutionReason: null,
    };
    vi.mocked(truth.findOccurrence).mockResolvedValue(occurrence);
    vi.mocked(truth.applyInteraction).mockResolvedValue({
      interaction: {
        id: 'interaction-complete-1',
        idempotencyKey: 'command-complete-1',
        identityId: 'i-1',
        routineId: 'r-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Completed',
        actedAt: 70_000 as never,
        responseLatencyMs: 9_000,
        snoozeDurationMs: null,
        metadata: null,
      },
      occurrence: {
        ...occurrence,
        resolutionState: 'Satisfied',
        resolvedAt: 70_000 as never,
        resolutionKind: 'ExplicitComplete',
      },
      replayed: false,
      occurrenceTransitioned: true,
    });
    const scheduleChanged = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: truth,
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onScheduleChanged: scheduleChanged,
      now: () => 70_000,
    });

    await service.respondToOccurrence({
      commandId: 'command-complete-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: occurrence.occurrenceKey,
      action: 'complete',
    });

    expect(scheduleChanged).toHaveBeenCalledTimes(1);
    expect(scheduleChanged).toHaveBeenCalledWith({ identityId: 'i-1', routineId: 'r-1' });
  });

  it('reports an explicit completion to the local runtime before schedule reconciliation', async () => {
    const truth = occurrenceTruthStore();
    const occurrence = {
      id: 'o-elapsed-complete-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:elapsed:profile-1000:1',
      triggerKind: 'Elapsed' as const,
      scheduledFor: null,
      becameDueAt: 61_000 as never,
      sourceRevision: 'profile-1000',
      resolutionState: 'Open' as const,
      resolvedAt: null,
      resolutionKind: null,
      resolutionReason: null,
    };
    vi.mocked(truth.findOccurrence).mockResolvedValue(occurrence);
    vi.mocked(truth.applyInteraction).mockResolvedValue({
      interaction: {
        id: 'interaction-elapsed-complete-1',
        idempotencyKey: 'command-elapsed-complete-1',
        identityId: 'i-1',
        routineId: 'r-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Completed',
        actedAt: 70_000 as never,
        responseLatencyMs: 9_000,
        snoozeDurationMs: null,
        metadata: null,
      },
      occurrence: {
        ...occurrence,
        resolutionState: 'Satisfied',
        resolvedAt: 70_000 as never,
        resolutionKind: 'ExplicitComplete',
      },
      replayed: false,
      occurrenceTransitioned: true,
    });
    const order: string[] = [];
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: truth,
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onOccurrenceResponded: (event) => {
        order.push('completed');
        expect(event).toEqual({
          identityId: 'i-1',
          routineId: 'r-1',
          occurrenceKey: occurrence.occurrenceKey,
          triggerKind: 'Elapsed',
          action: 'complete',
          at: 70_000,
        });
      },
      onScheduleChanged: () => {
        order.push('schedule');
      },
      now: () => 70_000,
    });

    await service.respondToOccurrence({
      commandId: 'command-elapsed-complete-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: occurrence.occurrenceKey,
      action: 'complete',
    });

    expect(order).toEqual(['completed', 'schedule']);
  });

  it('does not replay runtime completion feedback for an idempotent duplicate', async () => {
    const truth = occurrenceTruthStore();
    const occurrence = {
      id: 'o-elapsed-replay-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: 'routine:r-1:elapsed:profile-1000:1',
      triggerKind: 'Elapsed' as const,
      scheduledFor: null,
      becameDueAt: 61_000 as never,
      sourceRevision: 'profile-1000',
      resolutionState: 'Satisfied' as const,
      resolvedAt: 70_000 as never,
      resolutionKind: 'ExplicitComplete' as const,
      resolutionReason: null,
    };
    vi.mocked(truth.findOccurrence).mockResolvedValue(occurrence);
    vi.mocked(truth.applyInteraction).mockResolvedValue({
      interaction: {
        id: 'interaction-elapsed-replay-1',
        idempotencyKey: 'command-elapsed-replay-1',
        identityId: 'i-1',
        routineId: 'r-1',
        occurrenceKey: occurrence.occurrenceKey,
        action: 'Completed',
        actedAt: 70_000 as never,
        responseLatencyMs: 9_000,
        snoozeDurationMs: null,
        metadata: null,
      },
      occurrence,
      replayed: true,
      occurrenceTransitioned: false,
    });
    const completed = vi.fn();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: truth,
      protocolSessionStore: createInMemoryProtocolSessionStore(),
      onOccurrenceResponded: completed,
      now: () => 70_000,
    });

    await service.respondToOccurrence({
      commandId: 'command-elapsed-replay-1',
      identityId: 'i-1',
      routineId: 'r-1',
      occurrenceKey: occurrence.occurrenceKey,
      action: 'complete',
    });

    expect(completed).not.toHaveBeenCalled();
  });

  it('starts a Pomodoro through the deterministic ProtocolSession runtime', async () => {
    const sessions = createInMemoryProtocolSessionStore();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: sessions,
      now: () => 1_000,
    });

    const started = await service.startPresetProtocol({ identityId: 'i-1', methodId: 'pomodoro' });
    expect(started).toMatchObject({ identityId: 'i-1', state: 'Running' });
    const persisted = await sessions.findById({ identityId: 'i-1', sessionId: started.sessionId });
    expect(persisted?.snapshot().protocolSnapshot.cyclePolicy.cycles).toBe(4);
    expect(persisted?.snapshot().protocolSnapshot.breakPolicy.longBreakDurationMs).toBe(
      15 * 60_000,
    );
  });

  it('pauses, resumes and ends an existing protocol session through one fenced runtime', async () => {
    const sessions = createInMemoryProtocolSessionStore();
    const service = createRoutineCoachCommandService({
      routineProfileStore: profileStore(),
      runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
      temporaryOverrideStore: overrideStore(),
      occurrenceTruthStore: occurrenceTruthStore(),
      protocolSessionStore: sessions,
      now: () => 1_000,
    });
    const started = await service.startPresetProtocol({
      identityId: 'i-1',
      methodId: '50-10-protocol',
    });
    await expect(
      service.transitionProtocol({
        identityId: 'i-1',
        sessionId: started.sessionId,
        action: 'pause',
        at: 2_000,
      }),
    ).resolves.toMatchObject({ state: 'Paused' });
    await expect(
      service.transitionProtocol({
        identityId: 'i-1',
        sessionId: started.sessionId,
        action: 'resume',
        at: 3_000,
      }),
    ).resolves.toMatchObject({ state: 'Running' });
    await expect(
      service.transitionProtocol({
        identityId: 'i-1',
        sessionId: started.sessionId,
        action: 'end',
        at: 4_000,
      }),
    ).resolves.toMatchObject({ state: 'Completed' });
  });
});
