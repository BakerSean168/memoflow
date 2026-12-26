import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { builtinModules } from 'node:module';
import { PowerSyncDatabase } from '@powersync/node';
import type { DesktopLocalNotificationPort } from '@memoflow/notification-contracts';
import { parseIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createTaskLocalReminderPowerSync,
  type TaskLocalReminderConsumption,
} from './task-local-reminder.powersync';
import { createTaskLocalReminderPowerSync as createTaskLocalReminderFromMobile } from '../../mobile';
import { PowerSyncTaskPlanRepository } from './adapters/powersync/task-plan-powersync.repository';
import { PowerSyncTaskOccurrenceRepository } from './adapters/powersync/task-occurrence-powersync.repository';
import { UpdateTaskPlanUseCase } from '../application/use-cases/commands/update-task-plan.use-case';
import { PowerSyncTaskWriteTransactionRunner } from './adapters/powersync/powersync-task-write-transaction-runner';
import { TaskOccurrenceGenerationService } from '../domain/services/task-occurrence-generation-service';
import { TASK_REMINDER_BUSINESS_SOURCE } from './task-reminder-fire.handler';
import {
  aLoadedTaskPlan,
  anIdentityId,
  aRelativeReminder,
  aTimePointTiming,
  canonicalTaskPlanScheduleForTest,
  TASK_TEST_TIME_CONTEXT,
  TASK_TEST_USER_TIME_CONTEXT_PORT,
} from '../../testing';

const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const FORBIDDEN_MODULES = ['@memoflow/database', '@prisma/client', 'prisma', 'electron', 'express'];

function collectRuntimeImportSpecifiers(entryFile: string): string[] {
  const visited = new Set<string>();
  const external: string[] = [];

  function resolveLocal(fromFile: string, specifier: string): string | null {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.mts`,
      `${base}.js`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.js'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  }

  function extractRuntimeSpecifiers(source: string): string[] {
    const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const specs: string[] = [];
    const importExportRe = /\b(?:import|export)\s+(?!type\b)([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
    let match: RegExpExecArray | null;
    while ((match = importExportRe.exec(stripped)) !== null) {
      const clause = match[1]?.trim() ?? '';
      const spec = match[2] ?? '';
      if (!spec) continue;
      // Skip named-only type imports/exports: `{ type Foo, type Bar }`.
      if (clause.startsWith('{') && clause.endsWith('}')) {
        const items = clause
          .slice(1, -1)
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        if (items.length > 0 && items.every((item) => item.startsWith('type '))) continue;
      }
      specs.push(spec);
    }
    const sideEffectRe = /\bimport\s+['"]([^'"]+)['"]/g;
    while ((match = sideEffectRe.exec(stripped)) !== null) {
      if (match[1]) specs.push(match[1]);
    }
    const dynamicRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((match = dynamicRe.exec(stripped)) !== null) {
      if (match[1]) specs.push(match[1]);
    }
    return specs;
  }

  function walk(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    const source = fs.readFileSync(file, 'utf8');
    for (const specifier of extractRuntimeSpecifiers(source)) {
      if (specifier.startsWith('.')) {
        const resolved = resolveLocal(file, specifier);
        if (resolved) {
          if (
            resolved.endsWith(`${path.sep}prisma.ts`) ||
            resolved.includes(`${path.sep}schedule-projection${path.sep}`)
          ) {
            external.push(`FORBIDDEN_LOCAL:${path.relative(process.cwd(), resolved)}`);
          } else {
            walk(resolved);
          }
        }
      } else {
        external.push(specifier);
      }
    }
  }

  walk(entryFile);
  return external;
}

describe('task local reminder mobile export and policy injection', () => {
  const baseTime = Date.parse('2026-10-29T00:00:00.000Z');
  let db: PowerSyncDatabase;
  let dbPath: string;

  beforeEach(async () => {
    const { PowerSyncAppSchema } = await import('@memoflow/powersync-schema');
    dbPath = path.join(os.tmpdir(), `memoflow-task-mobile-${randomUUID()}.db`);
    db = new PowerSyncDatabase({
      schema: PowerSyncAppSchema,
      database: { dbFilename: dbPath },
    });
    await db.waitForReady();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
  });

  async function seedRelativeTask(owner: string, dayOffset = 0, minutesBefore = 30) {
    const schedule = canonicalTaskPlanScheduleForTest(
      'OneTime',
      baseTime + dayOffset * 86_400_000,
      aTimePointTiming(18 * 60),
      null,
    );
    const plan = aLoadedTaskPlan({
      identityId: owner,
      schedule,
      reminderConfig: aRelativeReminder(minutesBefore),
    });
    const plans = new PowerSyncTaskPlanRepository(db);
    const occurrences = new PowerSyncTaskOccurrenceRepository(db);
    await plans.save(plan);
    const [slot] = new TaskOccurrenceGenerationService().generateOccurrences(
      plan,
      TASK_TEST_TIME_CONTEXT,
    );
    await occurrences.saveMany([slot!]);
    return { plan, slot: slot!, dueAt: baseTime + dayOffset * 86_400_000 + 17.5 * 3_600_000 };
  }

  it('exports createTaskLocalReminderPowerSync from mobile without Prisma, Electron, or Node runtime imports', () => {
    expect(createTaskLocalReminderFromMobile).toBe(createTaskLocalReminderPowerSync);
    const mobileEntry = path.resolve(__dirname, '../../mobile/index.ts');
    const specifiers = collectRuntimeImportSpecifiers(mobileEntry);
    const forbidden = specifiers.filter(
      (spec) =>
        spec.startsWith('FORBIDDEN_LOCAL:') ||
        spec.startsWith('node:') ||
        NODE_BUILTINS.has(spec) ||
        FORBIDDEN_MODULES.some((mod) => spec === mod || spec.startsWith(`${mod}/`)),
    );
    expect(forbidden).toEqual([]);
  });

  it('does not produce reminders when unauthorized or when cutover is missing', async () => {
    const owner = anIdentityId();
    const { dueAt } = await seedRelativeTask(owner);
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const notifications = { enqueueNotificationRequested: enqueue, revoke: vi.fn() };
    const consumption: TaskLocalReminderConsumption = {
      has: vi.fn(async () => false),
      write: vi.fn(async () => {}),
    };

    const inactive = createTaskLocalReminderFromMobile(db, {
      identityId: owner,
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      notifications,
      isActive: () => false,
      cutoverId: 'MobileTaskCutover_unauthorized',
      readSyncedCutover: async () => baseTime,
      consumption,
    });
    expect(await inactive.sweep(dueAt)).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
    expect(consumption.write).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT id FROM task_local_reminder_cutovers')).toEqual([]);
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toEqual([]);

    const noCutover = createTaskLocalReminderFromMobile(db, {
      identityId: owner,
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      notifications,
      isActive: () => true,
      cutoverId: 'MobileTaskCutover_missing',
      readSyncedCutover: async () => null,
      consumption,
    });
    expect(await noCutover.sweep(dueAt)).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
    expect(consumption.write).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT id FROM task_local_reminder_cutovers')).toEqual([]);
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toEqual([]);
  });

  it('uses injected policy and consumes only valid plans for the specified identity', async () => {
    const owner = anIdentityId();
    const otherOwner = anIdentityId();
    const { plan: ownerPlan, slot: ownerSlot, dueAt } = await seedRelativeTask(owner);
    await seedRelativeTask(otherOwner);
    const cutoverId = `MobileTaskCutover_${owner}`;
    let boundary: number | null = baseTime;
    const consumed = new Set<string>();
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const create = () =>
      createTaskLocalReminderFromMobile(db, {
        identityId: owner,
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        notifications: { enqueueNotificationRequested: enqueue, revoke: vi.fn() },
        isActive: () => true,
        cutoverId,
        readSyncedCutover: async () => boundary,
        consumption: {
          has: async (_tx, key) => consumed.has(key),
          write: async (_tx, intent) => {
            consumed.add(intent.key);
          },
        },
      });

    expect(await create().sweep(baseTime)).toBe(dueAt);
    expect(await db.getAll('SELECT id, cutover_at FROM task_local_reminder_cutovers')).toEqual([
      { id: cutoverId, cutover_at: baseTime },
    ]);
    expect(await create().sweep(dueAt)).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const request = enqueue.mock.calls[0]![0];
    expect(request.envelope.identityId).toBe(owner);
    expect(request.envelope.relatedEntity).toEqual({ type: 'Task', id: ownerSlot.id });
    expect(consumed.size).toBe(1);
    // Desktop consumption table remains untouched when explicit policy is injected.
    expect(await db.getAll('SELECT id FROM task_reminder_consumptions')).toEqual([]);
    expect(
      await db.getAll(
        'SELECT DISTINCT plan_id FROM task_local_reminder_plans WHERE identity_id = ?',
        [owner],
      ),
    ).toEqual([{ plan_id: ownerPlan.id }]);
    expect(await create().allowsNotification(owner, request.envelope.idempotencyKey)).toBe(true);
    expect(await create().allowsNotification(otherOwner, request.envelope.idempotencyKey)).toBe(
      false,
    );

    // Changing the injected boundary after acquisition must stop without acquiring the new boundary.
    boundary = baseTime + 1_000;
    expect(await create().sweep(dueAt + 1_000)).toBeNull();
    expect(await create().allowsNotification(owner, request.envelope.idempotencyKey)).toBe(true);
    expect(await db.getAll('SELECT id, cutover_at FROM task_local_reminder_cutovers')).toEqual([
      { id: cutoverId, cutover_at: baseTime },
    ]);
  });

  it('handles modification, deletion, replay, and transaction rollback with injected policy', async () => {
    const owner = anIdentityId();
    const { plan, slot, dueAt } = await seedRelativeTask(owner, 0);
    const plans = new PowerSyncTaskPlanRepository(db);
    const occurrences = new PowerSyncTaskOccurrenceRepository(db);
    const runner = new PowerSyncTaskWriteTransactionRunner(db);
    const edit = new UpdateTaskPlanUseCase(
      plans,
      occurrences,
      runner,
      TASK_TEST_USER_TIME_CONTEXT_PORT,
      () => baseTime + 1_000,
    );
    const consumed = new Set<string>();
    let failConsumption = true;
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>(
      async (input, options) => {
        const tx = options?.txClient as Pick<PowerSyncDatabase, 'execute'>;
        await tx.execute(
          'INSERT INTO routine_local_notification_requested_outbox (id, identity_id, idempotency_key, status) VALUES (?, ?, ?, ?)',
          [input.operationId, input.envelope.identityId, input.envelope.idempotencyKey, 'pending'],
        );
        return {} as never;
      },
    );
    const revoke = vi.fn<DesktopLocalNotificationPort['revoke']>().mockResolvedValue('task-fact');
    const onWithdrawn = vi.fn();
    const cutoverId = `MobileTaskCutover_lifecycle_${owner}`;
    const driver = () =>
      createTaskLocalReminderFromMobile(db, {
        identityId: owner,
        userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
        notifications: { enqueueNotificationRequested: enqueue, revoke },
        isActive: () => true,
        onWithdrawn,
        cutoverId,
        readSyncedCutover: async () => baseTime,
        consumption: {
          has: async (_tx, key) => consumed.has(key),
          write: async (_tx, intent) => {
            if (failConsumption) throw new Error('injected consumption failure');
            consumed.add(intent.key);
          },
        },
      });

    // Transaction rollback: failing consumption.write reverts outbox, plan, and cutover writes.
    await expect(driver().sweep(dueAt)).rejects.toThrow('injected consumption failure');
    expect(await db.getAll('SELECT id FROM routine_local_notification_requested_outbox')).toEqual(
      [],
    );
    expect(await db.getAll('SELECT id FROM task_local_reminder_plans')).toEqual([]);
    expect(await db.getAll('SELECT id FROM task_local_reminder_cutovers')).toEqual([]);
    expect(consumed.size).toBe(0);

    // Modification: move task to next day before first successful consumption.
    failConsumption = false;
    enqueue.mockClear();
    expect(await driver().sweep(baseTime)).toBe(dueAt);
    const nextSchedule = canonicalTaskPlanScheduleForTest(
      'OneTime',
      baseTime + 86_400_000,
      aTimePointTiming(18 * 60),
      null,
    );
    expect((await edit.execute(plan.id, owner, { schedule: nextSchedule.toDTO() })).ok).toBe(true);
    const movedDue = dueAt + 86_400_000;
    expect(await driver().sweep(dueAt)).toBe(movedDue);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT state FROM task_local_reminder_plans ORDER BY state')).toEqual([
      { state: 'pending' },
      { state: 'revoked' },
    ]);

    // Replay: fire once; clock rollback and repeated sweeps stay idempotent.
    await driver().sweep(movedDue);
    await driver().sweep(baseTime);
    await driver().sweep(movedDue + 1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const activeKey = enqueue.mock.calls[0]![0].envelope.idempotencyKey;
    expect(await driver().allowsNotification(owner, activeKey)).toBe(true);

    // Deletion: delete occurrence -> allowsNotification turns false, sweep revokes & withdraws.
    await db.execute('UPDATE task_occurrences SET deleted_at = ? WHERE id = ?', [
      new Date(movedDue + 2).toISOString(),
      slot.id,
    ]);
    expect(await driver().allowsNotification(owner, activeKey)).toBe(false);
    await driver().sweep(movedDue + 2);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(onWithdrawn).toHaveBeenCalledWith('task-fact');

    // Replay after local ledger loss: restoring entity + wiping ledger still skips consumed key.
    await db.execute('UPDATE task_occurrences SET deleted_at = NULL WHERE id = ?', [slot.id]);
    await db.execute('DELETE FROM task_local_reminder_plans');
    await db.execute('DELETE FROM task_local_reminder_cutovers');
    await driver().sweep(movedDue + 3);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('preserves desktop default policy and canonical keys when no overrides are supplied', async () => {
    const owner = anIdentityId();
    const { dueAt } = await seedRelativeTask(owner);
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, task_reminder_cutover_at, task_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [owner, new Date(baseTime).toISOString()],
    );
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const driver = createTaskLocalReminderPowerSync(db, {
      identityId: owner,
      userTimeContextPort: TASK_TEST_USER_TIME_CONTEXT_PORT,
      notifications: { enqueueNotificationRequested: enqueue, revoke: vi.fn() },
      isActive: () => true,
    });

    expect(await driver.sweep(baseTime)).toBe(dueAt);
    expect(await db.getAll('SELECT id, cutover_at FROM task_local_reminder_cutovers')).toEqual([
      { id: derivePrefixedId('TaskLocalReminderCutover', [owner]), cutover_at: baseTime },
    ]);
    expect(await driver.sweep(dueAt)).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = enqueue.mock.calls[0]![0];
    const parsedKey = parseIdempotencyKeyString(input.envelope.idempotencyKey);
    expect(parsedKey?.identityId).toBe(owner);
    expect(parsedKey?.source).toBe(TASK_REMINDER_BUSINESS_SOURCE);
    expect(parsedKey?.occurrenceKey.startsWith('TaskReminder_')).toBe(true);
    expect(input.envelope.suggestedChannels).toEqual(['InApp', 'Desktop']);
    expect(await db.getAll('SELECT id FROM task_reminder_consumptions')).toEqual([
      { id: input.envelope.occurrenceKey },
    ]);
  });
});
