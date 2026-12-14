import { describe, expect, it } from 'vitest';
import { createRecurrenceEngine } from '@memoflow/time';
import {
  createRoutineScheduleProjectionSource,
  type RoutineScheduleProjectionSource,
  type RoutineScheduleSnapshot,
  type RoutineScheduleStateReader,
} from '../routine-schedule-projection-source';
import {
  ROUTINE_ELAPSED_HANDLER_KEY,
  ROUTINE_ELAPSED_PAYLOAD_VERSION,
  ROUTINE_SCHEDULING_OWNER_TYPE,
  ROUTINE_WALLCLOCK_HANDLER_KEY,
  ROUTINE_WALLCLOCK_PAYLOAD_VERSION,
  buildRoutineElapsedSchedulingKey,
  buildRoutineWallClockSchedulingKey,
} from '../routine-schedule-contract';
import {
  computeRoutineScheduleRevision,
  createElapsedTrigger,
  createWallClockTrigger,
  createTemporaryOverride,
  type RoutineTemporaryOverride,
} from '../../../domain/routine';
import {
  FIXTURE_F,
  buildFixtureFRoutine,
  fixtureOccurrenceKey,
  fixtureTrigger,
} from './test-support';

function createReader(options?: {
  snapshot?:
    | (Omit<RoutineScheduleSnapshot, 'lastWallClockScheduledFor'> & {
        lastWallClockScheduledFor?: number | null;
      })
    | null;
}): RoutineScheduleStateReader {
  const input =
    options?.snapshot === undefined
      ? { definition: buildFixtureFRoutine(), durableProfileGateOpen: true }
      : options.snapshot;
  const snapshot: RoutineScheduleSnapshot | null =
    input == null ? null : { lastWallClockScheduledFor: null, ...input };
  return {
    async readRoutineScheduleSnapshot() {
      return snapshot;
    },
    async listRoutineRefs() {
      return [];
    },
  };
}

function createSource(
  reader: RoutineScheduleStateReader,
  options?: { now?: number },
): RoutineScheduleProjectionSource {
  return createRoutineScheduleProjectionSource({
    reader,
    recurrenceEngine: createRecurrenceEngine(),
    now: () => options?.now ?? Date.parse('2026-08-25T07:00:00.000Z'),
  });
}

describe('createRoutineScheduleProjectionSource (ROUTINE-3401)', () => {
  it.each([
    ['2027-03-13', '2027-03-14T14:00:00Z', '2027-03-14T13:30:00Z'],
    ['2026-10-31', '2026-11-01T15:00:00Z', '2026-11-01T14:30:00Z'],
  ])(
    'keeps latest missed WallClock and stable keys across DST from %s',
    async (startDate, now, expected) => {
      const source = createSource(
        createReader({
          snapshot: {
            definition: buildFixtureFRoutine({
              activatedAt: new Date(startDate),
              trigger: createWallClockTrigger({
                localTime: '09:30',
                timeZone: 'America/New_York',
                recurrence: { startDate, frequency: 'daily' },
              }),
            }),
            durableProfileGateOpen: true,
          },
        }),
        { now: Date.parse(now) },
      );
      const first = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
      const second = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
      expect(first.desired).toHaveLength(1);
      expect(first.desired[0]!.runAt).toBe(Date.parse(expected));
      expect(first.desired[0]!.runAt).toBeLessThan(Date.parse(now));
      expect(second.desired).toEqual(first.desired);
    },
  );

  it('repairs an overdue one-shot occurrence from the durable cursor', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({ trigger: fixtureTrigger({ count: 1 }) }),
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: null,
        },
      }),
      { now: FIXTURE_F.firstOccurrenceAt + 1 },
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]?.runAt).toBe(FIXTURE_F.firstOccurrenceAt);
  });

  it('coalesces a recurring backlog to its latest overdue occurrence', async () => {
    const repairAt = FIXTURE_F.firstOccurrenceAt + 365 * 24 * 60 * 60_000;
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine(),
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: null,
        },
      }),
      { now: repairAt },
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]?.runAt).toBe(repairAt);

    const nextPlan = await createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine(),
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: plan.desired[0]!.runAt,
        },
      }),
      { now: repairAt },
    ).buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(nextPlan.desired[0]?.runAt).toBe(repairAt + 24 * 60 * 60_000);
  });

  it('does not re-plan an already committed WallClock occurrence', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({ trigger: fixtureTrigger({ count: 1 }) }),
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: FIXTURE_F.firstOccurrenceAt,
        },
      }),
      { now: FIXTURE_F.firstOccurrenceAt - 1 },
    );
    expect(
      (await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId)).desired,
    ).toEqual([]);
  });

  it('projects exactly one durable intent at the canonical 23:30 Asia/Shanghai instant', async () => {
    const source = createSource(createReader());
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);

    expect(plan.owner.type).toBe(ROUTINE_SCHEDULING_OWNER_TYPE);
    expect(plan.owner.id).toBe(FIXTURE_F.routineId);
    expect(plan.desired).toHaveLength(1);

    const intent = plan.desired[0];
    expect(intent.handlerKey).toBe(ROUTINE_WALLCLOCK_HANDLER_KEY);
    expect(intent.payloadVersion).toBe(ROUTINE_WALLCLOCK_PAYLOAD_VERSION);
    expect(intent.runAt).toBe(FIXTURE_F.firstOccurrenceAt);
    expect(intent.schedulingKey).toBe(
      buildRoutineWallClockSchedulingKey(FIXTURE_F.routineId, fixtureOccurrenceKey()),
    );
    expect(intent.payload).toEqual({
      routineId: FIXTURE_F.routineId,
      identityId: FIXTURE_F.identityId,
      occurrenceKey: fixtureOccurrenceKey(),
      scheduledFor: FIXTURE_F.firstOccurrenceAt,
      sourceRevision: FIXTURE_F.version,
    });
  });

  it('projects nothing while the identity-scoped global Routine gate is disabled', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine(),
          globalEnabled: false,
          durableProfileGateOpen: true,
        },
      }),
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('projects nothing when every durable Profile/Membership path is gated off', async () => {
    const source = createSource(
      createReader({
        snapshot: { definition: buildFixtureFRoutine(), durableProfileGateOpen: false },
      }),
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('projects nothing for a disabled routine (owner key stays canonical)', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({ enabled: false }),
          durableProfileGateOpen: true,
        },
      }),
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
    expect(plan.owner.id).toBe(FIXTURE_F.routineId);
  });

  it('projects durable last-satisfied Elapsed without a Desktop runtime', async () => {
    const activatedAt = Date.parse('2026-08-25T06:00:00.000Z');
    const trigger = createElapsedTrigger({ durationMs: 60 * 60_000 });
    const revision = encodeURIComponent(computeRoutineScheduleRevision({ trigger, activatedAt }));
    const expectedOccurrenceKey = `routine:${FIXTURE_F.routineId}:elapsed:revision-${revision}:activation-${activatedAt}:1`;
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger,
            activatedAt: new Date(activatedAt),
          }),
          durableProfileGateOpen: true,
          elapsedOccurrences: [],
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);

    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]).toMatchObject({
      handlerKey: ROUTINE_ELAPSED_HANDLER_KEY,
      payloadVersion: ROUTINE_ELAPSED_PAYLOAD_VERSION,
      runAt: activatedAt + 60 * 60_000,
      schedulingKey: buildRoutineElapsedSchedulingKey(FIXTURE_F.routineId, expectedOccurrenceKey),
      payload: {
        routineId: FIXTURE_F.routineId,
        identityId: FIXTURE_F.identityId,
        occurrenceKey: expectedOccurrenceKey,
        scheduledFor: activatedAt + 60 * 60_000,
        dueAt: activatedAt + 60 * 60_000,
        sourceRevision: FIXTURE_F.version,
      },
    });
  });

  it('keeps profile-activation Elapsed local and out of the Scheduler', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger: createElapsedTrigger({
              durationMs: 60_000,
              anchor: 'profile-activation',
            }),
          }),
          durableProfileGateOpen: true,
        },
      }),
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('does not project another durable Elapsed while its business occurrence is open', async () => {
    const activatedAt = Date.parse('2026-08-25T06:00:00.000Z');
    const trigger = createElapsedTrigger({ durationMs: 60 * 60_000 });
    const revision = encodeURIComponent(computeRoutineScheduleRevision({ trigger, activatedAt }));
    const occurrenceKey = `routine:${FIXTURE_F.routineId}:elapsed:revision-${revision}:activation-${activatedAt}:1`;
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger,
            activatedAt: new Date(activatedAt),
          }),
          durableProfileGateOpen: true,
          elapsedOccurrences: [
            {
              occurrenceKey,
              sourceRevision: String(FIXTURE_F.version),
              resolutionState: 'Open',
              resolvedAt: null,
            },
          ],
        },
      }),
    );

    expect(
      (await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId)).desired,
    ).toEqual([]);
  });

  it('projects a distinct snooze wake-up for the same open Elapsed occurrence', async () => {
    const activatedAt = Date.parse('2026-08-25T06:00:00.000Z');
    const occurrenceKey =
      'routine:' + FIXTURE_F.routineId + ':elapsed:activation-' + activatedAt + ':1';
    const snoozeUntil = Date.parse('2026-08-25T07:10:00.000Z');
    const notificationOccurrenceKey = occurrenceKey + ':snooze:' + snoozeUntil;
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger: createElapsedTrigger({ durationMs: 60 * 60_000 }),
            activatedAt: new Date(activatedAt),
          }),
          durableProfileGateOpen: true,
          temporaryOverride: createTemporaryOverride({
            snoozeUntil,
            expiresAt: snoozeUntil,
            reason: 'user snoozed the open reminder',
            source: 'user',
          }),
          elapsedOccurrences: [
            {
              occurrenceKey,
              sourceRevision: String(FIXTURE_F.version),
              resolutionState: 'Open',
              resolvedAt: null,
            },
          ],
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);

    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]).toMatchObject({
      handlerKey: ROUTINE_ELAPSED_HANDLER_KEY,
      runAt: snoozeUntil,
      schedulingKey: buildRoutineElapsedSchedulingKey(
        FIXTURE_F.routineId,
        notificationOccurrenceKey,
      ),
      payload: {
        occurrenceKey,
        notificationOccurrenceKey,
        scheduledFor: snoozeUntil,
        dueAt: snoozeUntil,
      },
    });
  });

  it('re-anchors last-satisfied Elapsed to its durable completion time', async () => {
    const activatedAt = Date.parse('2026-08-25T06:00:00.000Z');
    const resolvedAt = Date.parse('2026-08-25T07:05:00.000Z');
    const trigger = createElapsedTrigger({ durationMs: 60 * 60_000 });
    const revision = encodeURIComponent(computeRoutineScheduleRevision({ trigger, activatedAt }));
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger,
            activatedAt: new Date(activatedAt),
          }),
          durableProfileGateOpen: true,
          elapsedOccurrences: [
            {
              occurrenceKey: `routine:${FIXTURE_F.routineId}:elapsed:revision-${revision}:activation-${activatedAt}:1`,
              sourceRevision: String(FIXTURE_F.version),
              resolutionState: 'Satisfied',
              resolvedAt,
            },
          ],
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]!.runAt).toBe(resolvedAt + 60 * 60_000);
    expect(plan.desired[0]!.payload).toMatchObject({
      dueAt: resolvedAt + 60 * 60_000,
    });
    expect((plan.desired[0]!.payload as { occurrenceKey: string }).occurrenceKey).toMatch(
      new RegExp(
        `^routine:${FIXTURE_F.routineId}:elapsed:revision-${revision}:satisfied-[0-9a-f-]{36}:1$`,
      ),
    );
  });

  it('does not project a new satisfied anchor over an unresolved activation occurrence', async () => {
    const activatedAt = Date.parse('2026-08-25T06:00:00.000Z');
    const resolvedAt = activatedAt + 60_000;
    const trigger = createElapsedTrigger({ durationMs: 60_000, anchor: 'last-satisfied' });
    const revision = encodeURIComponent(computeRoutineScheduleRevision({ trigger, activatedAt }));
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({
            trigger,
            activatedAt: new Date(activatedAt),
          }),
          durableProfileGateOpen: true,
          elapsedOccurrences: [
            {
              occurrenceKey: `routine:${FIXTURE_F.routineId}:elapsed:revision-${revision}:activation-${activatedAt}:1`,
              sourceRevision: String(FIXTURE_F.version),
              resolutionState: 'Open',
              resolvedAt: null,
            },
            {
              occurrenceKey: 'completed-on-another-host',
              sourceRevision: String(FIXTURE_F.version),
              resolutionState: 'Satisfied',
              resolvedAt,
            },
          ],
        },
      }),
    );
    expect(
      (await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId)).desired,
    ).toEqual([]);
  });

  it('projects nothing when the snapshot is missing', async () => {
    const source = createSource(createReader({ snapshot: null }));
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('projects nothing once the recurrence count is exhausted', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({ trigger: fixtureTrigger({ count: 1 }) }),
          durableProfileGateOpen: true,
          lastWallClockScheduledFor: FIXTURE_F.firstOccurrenceAt,
        },
      }),
      { now: Date.parse('2026-08-26T00:00:00.000Z') },
    );
    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('shifts the durable invocation past an active snooze to the next eligible occurrence', async () => {
    const snooze = createSnoozeFixture();
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine(),
          durableProfileGateOpen: true,
          temporaryOverride: snooze,
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);

    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]!.runAt).toBe(FIXTURE_F.nextOccurrenceAt);
    expect(plan.desired[0]!.schedulingKey).toBe(
      buildRoutineWallClockSchedulingKey(
        FIXTURE_F.routineId,
        `routine:${FIXTURE_F.routineId}:oc:${FIXTURE_F.nextOccurrenceAt}`,
      ),
    );
  });

  it('projects nothing while a suppress window covers every remaining candidate occurrence', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine({ trigger: fixtureTrigger({ count: 3 }) }),
          durableProfileGateOpen: true,
          temporaryOverride: createTemporaryOverride({
            suppressUntil: Date.parse('2026-08-28T00:00:00.000Z'),
            expiresAt: Date.parse('2026-08-28T00:00:00.000Z'),
            reason: 'user suppress',
            source: 'user',
          }),
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);
    expect(plan.desired).toEqual([]);
  });

  it('treats an expired snooze as neutral and restores the canonical occurrence', async () => {
    const source = createSource(
      createReader({
        snapshot: {
          definition: buildFixtureFRoutine(),
          durableProfileGateOpen: true,
          temporaryOverride: createTemporaryOverride({
            snoozeUntil: Date.parse('2026-08-24T16:00:00.000Z'),
            expiresAt: Date.parse('2026-08-24T23:00:00.000Z'),
            reason: 'expired snooze',
            source: 'user',
          }),
        },
      }),
    );

    const plan = await source.buildRoutinePlan(FIXTURE_F.routineId, FIXTURE_F.identityId);

    expect(plan.desired).toHaveLength(1);
    expect(plan.desired[0]!.runAt).toBe(FIXTURE_F.firstOccurrenceAt);
    expect(plan.desired[0]!.schedulingKey).toBe(
      buildRoutineWallClockSchedulingKey(FIXTURE_F.routineId, fixtureOccurrenceKey()),
    );
  });
});

function createSnoozeFixture(): RoutineTemporaryOverride {
  return createTemporaryOverride({
    snoozeUntil: Date.parse('2026-08-25T16:00:00.000Z'),
    expiresAt: Date.parse('2026-08-25T16:00:00.000Z'),
    reason: 'snoozed during evening wind-down',
    source: 'user',
  });
}
