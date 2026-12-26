import { createMobileReminderNotificationPort } from '@memoflow/notification/mobile';
import { buildIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { createInMemoryRoutineRuntimeContextStore } from '@memoflow/routine/mobile';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  classifyMobileReminderNotificationKey,
  composeMobileReminderAllowance,
  createMobileLocalReminderConsumption,
  createMobileReminderOwnershipPolicy,
  createRoutineReminderValidityChecker,
} from './reminder-ownership';

const OWNER_A = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const OWNER_B = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';
const GUEST_ID = 'local-guest:device-001';
const BASE_TIME = Date.parse('2026-12-26T08:00:00.000Z');
const BASE_ISO = new Date(BASE_TIME).toISOString();

function reminderKey(identityId: string, source: string, occurrenceKey: string): string {
  return buildIdempotencyKeyString({ identityId, source, occurrenceKey });
}

function seedRoutine(
  sql: ReturnType<typeof createPowerSyncSqliteFixture>['sql'],
  input: {
    identityId?: string;
    routineId: string;
    occurrenceKey: string;
    enabled?: 0 | 1;
    resolutionState?: 'Open' | 'Satisfied' | 'Skipped' | 'Expired';
    globalEnabled?: 0 | 1;
  },
) {
  const identityId = input.identityId ?? OWNER_A;
  if (input.globalEnabled !== undefined) {
    sql
      .prepare(
        `INSERT INTO routine_preferences (id, identity_id, global_enabled, version, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
      )
      .run(`pref:${identityId}`, identityId, input.globalEnabled, BASE_ISO, BASE_ISO);
  }
  sql
    .prepare(
      `INSERT INTO routine_definitions
        (id, identity_id, name, description, enabled, trigger_json, activated_at, version, created_at, updated_at)
       VALUES (?, ?, 'Routine', null, ?, null, ?, 1, ?, ?)`,
    )
    .run(input.routineId, identityId, input.enabled ?? 1, BASE_ISO, BASE_ISO, BASE_ISO);
  sql
    .prepare(
      `INSERT INTO routine_occurrences
        (id, identity_id, routine_id, source, occurrence_key, scheduled_for, source_revision,
         idempotency_key, status, trigger_kind, became_due_at, resolution_state, resolved_at,
         attempt, created_at, updated_at)
       VALUES (?, ?, ?, 'routine', ?, ?, '1', ?, 'succeeded', 'WallClock', ?, ?, null, 1, ?, ?)`,
    )
    .run(
      `occ:${input.occurrenceKey}`,
      identityId,
      input.routineId,
      input.occurrenceKey,
      BASE_ISO,
      `idem:${input.occurrenceKey}`,
      BASE_ISO,
      input.resolutionState ?? 'Open',
      BASE_ISO,
      BASE_ISO,
    );
}

describe('reminder-ownership', () => {
  it('enforces device-local ownership per profile/identity without touching synced cutover tables', async () => {
    const fixture = createPowerSyncSqliteFixture();
    onTestFinished(() => fixture.close());

    const policy = createMobileReminderOwnershipPolicy({
      identityId: OWNER_A,
      profile: 'work',
      initialCutoverAt: BASE_TIME,
    });
    expect(policy.isGuest).toBe(false);
    expect(policy.isOwned(OWNER_A)).toBe(true);
    expect(policy.isOwned(OWNER_B)).toBe(false);

    const taskCutoverId = policy.cutoverIdFor('task');
    const goalCutoverId = policy.cutoverIdFor('goal');
    expect(taskCutoverId).not.toBe(goalCutoverId);

    // No row yet -> returns local initialCutoverAt without reading notification_desktop_cutovers.
    expect(await policy.readCutover('task', fixture.db)).toBe(BASE_TIME);

    // Persisted local cutover stays stable even if policy restarts with a newer clock.
    fixture.sql
      .prepare(
        `INSERT INTO task_local_reminder_cutovers (id, identity_id, cutover_at) VALUES (?, ?, ?)`,
      )
      .run(taskCutoverId, OWNER_A, BASE_TIME - 60_000);
    expect(await policy.readCutover('task', fixture.db)).toBe(BASE_TIME - 60_000);

    // Closing ownership immediately disables admission and local cutover.
    policy.close();
    expect(policy.isActive()).toBe(false);
    expect(policy.isOwned(OWNER_A)).toBe(false);
    expect(await policy.readCutover('task', fixture.db)).toBeNull();
  });

  it('permanently closes old identity admission when the active account switches', async () => {
    let activeIdentity = OWNER_A;
    const policy = createMobileReminderOwnershipPolicy({
      identityId: OWNER_A,
      profile: 'default',
      getCurrentIdentityId: () => activeIdentity,
      initialCutoverAt: BASE_TIME,
    });
    expect(policy.isOwned(OWNER_A)).toBe(true);

    // Switch account to OWNER_B.
    activeIdentity = OWNER_B;
    expect(policy.isActive()).toBe(false);
    expect(policy.isOwned(OWNER_A)).toBe(false);
    expect(policy.isOwned(OWNER_B)).toBe(false);

    // Even if activeIdentity flaps back to OWNER_A, old policy stays closed.
    activeIdentity = OWNER_A;
    expect(policy.isActive()).toBe(false);
    expect(policy.isOwned(OWNER_A)).toBe(false);
  });

  it('recognizes guest identities under the existing local-guest prefix rule', () => {
    const guestPolicy = createMobileReminderOwnershipPolicy({
      identityId: GUEST_ID,
      profile: 'guest-device-001',
      initialCutoverAt: BASE_TIME,
    });
    expect(guestPolicy.isGuest).toBe(true);
    expect(guestPolicy.isOwned(GUEST_ID)).toBe(true);
    expect(guestPolicy.isOwned(OWNER_A)).toBe(false);
  });

  it('tracks device-local consumption from existing Facts/outbox rows without writing synced tables', async () => {
    const fixture = createPowerSyncSqliteFixture();
    onTestFinished(() => fixture.close());

    const policy = createMobileReminderOwnershipPolicy({
      identityId: OWNER_A,
      initialCutoverAt: BASE_TIME,
    });
    const consumption = createMobileLocalReminderConsumption({
      ownershipPolicy: policy,
      scope: 'shared',
      notificationKey: (id) => reminderKey(OWNER_A, 'task', id),
    });

    expect(await consumption.has(fixture.db, 'TaskReminder_1')).toBe(false);

    fixture.sql
      .prepare(
        `INSERT INTO notifications
          (id, identity_id, workflow_key, topic, idempotency_key, title, content, type, category,
           created_at, updated_at)
         VALUES ('fact-1', ?, 'task.reminder', 'task.reminder', ?, 'T', 'C', 'Reminder', 'Task', ?, ?)`,
      )
      .run(OWNER_A, reminderKey(OWNER_A, 'task', 'TaskReminder_1'), BASE_ISO, BASE_ISO);

    expect(await consumption.has(fixture.db, 'TaskReminder_1')).toBe(true);
    expect(
      fixture.sql.prepare('SELECT COUNT(*) AS count FROM task_reminder_consumptions').get(),
    ).toEqual({ count: 0 });
    expect(
      fixture.sql.prepare('SELECT COUNT(*) AS count FROM goal_reminder_consumptions').get(),
    ).toEqual({ count: 0 });

    // Works with mobile port on rollback too.
    const port = createMobileReminderNotificationPort(fixture.db, { scope: 'shared' });
    await expect(
      fixture.db.writeTransaction(async (tx) => {
        await port.enqueueNotificationRequested(
          {
            operationId: 'op-rb',
            envelope: {
              identityId: OWNER_A,
              source: 'task',
              occurrenceKey: 'TaskReminder_2',
              idempotencyKey: reminderKey(OWNER_A, 'task', 'TaskReminder_2'),
              workflowKey: 'task.reminder',
              content: { title: 'Task', content: 'Due' },
            },
          },
          { txClient: tx },
        );
        throw new Error('fail consumption');
      }),
    ).rejects.toThrow('fail consumption');
    expect(await consumption.has(fixture.db, 'TaskReminder_2')).toBe(false);
  });

  it('checks Routine validity against definition, occurrence state, preferences, profiles and suppression overrides', async () => {
    const fixture = createPowerSyncSqliteFixture();
    onTestFinished(() => fixture.close());

    const runtimeContextStore = createInMemoryRoutineRuntimeContextStore();
    const policy = createMobileReminderOwnershipPolicy({
      identityId: OWNER_A,
      initialCutoverAt: BASE_TIME,
    });
    const checker = createRoutineReminderValidityChecker({
      db: fixture.db,
      ownershipPolicy: policy,
      runtimeContextStore,
      now: () => BASE_TIME,
    });

    seedRoutine(fixture.sql, {
      routineId: 'r-open',
      occurrenceKey: 'oc-open',
      resolutionState: 'Open',
      enabled: 1,
    });
    seedRoutine(fixture.sql, {
      routineId: 'r-done',
      occurrenceKey: 'oc-done',
      resolutionState: 'Satisfied',
      enabled: 1,
    });
    seedRoutine(fixture.sql, {
      routineId: 'r-disabled',
      occurrenceKey: 'oc-disabled',
      resolutionState: 'Open',
      enabled: 0,
    });

    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-open'))).toBe(true);
    expect(
      await checker(
        OWNER_A,
        reminderKey(OWNER_A, 'routine', `oc-open:snooze:${BASE_TIME + 60_000}`),
      ),
    ).toBe(true);
    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-done'))).toBe(false);
    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-disabled'))).toBe(false);
    expect(await checker(OWNER_B, reminderKey(OWNER_B, 'routine', 'oc-open'))).toBe(false);

    // Active profile gate.
    fixture.sql
      .prepare(
        `INSERT INTO routine_profiles (id, identity_id, name, description, enabled, version, created_at, updated_at)
         VALUES ('p-work', ?, 'Work', null, 1, 1, ?, ?)`,
      )
      .run(OWNER_A, BASE_ISO, BASE_ISO);
    fixture.sql
      .prepare(
        `INSERT INTO routine_profile_memberships (id, identity_id, profile_id, routine_id, enabled, version, created_at, updated_at)
         VALUES ('m-1', ?, 'p-work', 'r-open', 1, 1, ?, ?)`,
      )
      .run(OWNER_A, BASE_ISO, BASE_ISO);
    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-open'))).toBe(false);
    runtimeContextStore.setProfileActive({
      identityId: OWNER_A,
      profileId: 'p-work',
      active: true,
    });
    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-open'))).toBe(true);

    // Active suppression override.
    fixture.sql
      .prepare(
        `INSERT INTO routine_temporary_overrides (id, identity_id, routine_id, override_json, version, created_at, updated_at)
         VALUES ('ov-1', ?, 'r-open', ?, 1, ?, ?)`,
      )
      .run(
        OWNER_A,
        JSON.stringify({ suppressUntil: BASE_TIME + 60_000, expiresAt: BASE_TIME + 120_000 }),
        BASE_ISO,
        BASE_ISO,
      );
    expect(await checker(OWNER_A, reminderKey(OWNER_A, 'routine', 'oc-open'))).toBe(false);
  });

  it('composes Task, Goal, and Routine allowance checks without blocking ordinary non-reminder notifications', async () => {
    const policy = createMobileReminderOwnershipPolicy({
      identityId: OWNER_A,
      initialCutoverAt: BASE_TIME,
    });
    const taskAllows = vi.fn(async () => true);
    const goalAllows = vi.fn(async () => false);
    const routineAllows = vi.fn(async () => true);

    const allows = composeMobileReminderAllowance({
      ownershipPolicy: policy,
      taskAllowsNotification: taskAllows,
      goalAllowsNotification: goalAllows,
      routineAllowsNotification: routineAllows,
    });

    const taskKey = reminderKey(OWNER_A, 'task', 'TaskReminder_1');
    const goalKey = reminderKey(OWNER_A, 'goal-reminder', 'GoalReminder_1');
    const routineKey = reminderKey(OWNER_A, 'routine', 'oc-1');
    const systemKey = reminderKey(OWNER_A, 'notification', 'sys-1');
    const taskNonReminderKey = reminderKey(OWNER_A, 'task', 'task-assigned-1');

    expect(classifyMobileReminderNotificationKey(systemKey)).toBeNull();
    expect(classifyMobileReminderNotificationKey(taskNonReminderKey)).toBeNull();

    expect(await allows(OWNER_A, taskKey)).toBe(true);
    expect(await allows(OWNER_A, goalKey)).toBe(false);
    expect(await allows(OWNER_A, routineKey)).toBe(true);
    expect(await allows(OWNER_A, systemKey)).toBe(true);
    expect(await allows(OWNER_A, taskNonReminderKey)).toBe(true);

    // After closing ownership, all reminder keys are blocked, while ordinary notifications pass.
    policy.close();
    expect(await allows(OWNER_A, taskKey)).toBe(false);
    expect(await allows(OWNER_A, goalKey)).toBe(false);
    expect(await allows(OWNER_A, routineKey)).toBe(false);
    expect(await allows(OWNER_A, systemKey)).toBe(true);
    expect(await allows(OWNER_A, taskNonReminderKey)).toBe(true);
    expect(await allows(OWNER_B, systemKey)).toBe(true);
  });
});
