import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { builtinModules } from 'node:module';
import { PowerSyncDatabase } from '@powersync/node';
import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { createTimeContext } from '@memoflow/time';
import type { DesktopLocalNotificationPort } from '@memoflow/notification-contracts';
import { parseIdempotencyKeyString } from '@memoflow/reliable-messaging-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGoalLocalReminderPowerSync,
  type GoalLocalReminderConsumption,
} from './goal-local-reminder.powersync';
import { createGoalLocalReminderPowerSync as createGoalLocalReminderFromMobile } from '../../mobile';
import { GOAL_REMINDER_NOTIFICATION_SOURCE } from './goal-reminder-fire.handler';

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

describe('goal local reminder mobile export and policy injection', () => {
  const cutoverAt = Date.parse('2030-02-01T00:00:00.000Z');
  const timePort = {
    getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
  };
  let db: PowerSyncDatabase;
  let dbPath: string;

  beforeEach(async () => {
    dbPath = path.join(os.tmpdir(), `memoflow-goal-mobile-${randomUUID()}.db`);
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

  async function seedGoalWithReminder(owner: string, triggerValues: number[], name = 'Goal') {
    const goalId = `IGoalId_${randomUUID()}`;
    const iso = new Date(cutoverAt).toISOString();
    await db.execute(
      `INSERT INTO goals (id, identity_id, name, status, sort_order, reminder_config, version, created_at, updated_at)
       VALUES (?, ?, ?, 'InProgress', 0, ?, 1, ?, ?)`,
      [
        goalId,
        owner,
        name,
        JSON.stringify({
          enabled: true,
          triggers: triggerValues.map((value) => ({ value, type: 'AbsoluteAt', enabled: true })),
        }),
        iso,
        iso,
      ],
    );
    return goalId;
  }

  it('exports createGoalLocalReminderPowerSync from mobile without Prisma, Electron, or Node runtime imports', () => {
    expect(createGoalLocalReminderFromMobile).toBe(createGoalLocalReminderPowerSync);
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
    const owner = `IdentityId_${randomUUID()}`;
    const due = cutoverAt + 3_600_000;
    await seedGoalWithReminder(owner, [due]);
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const notifications = { enqueueNotificationRequested: enqueue, revoke: vi.fn() };
    const consumption: GoalLocalReminderConsumption = {
      has: vi.fn(async () => false),
      write: vi.fn(async () => {}),
    };

    const inactive = createGoalLocalReminderFromMobile(db, {
      identityId: owner,
      userTimeContextPort: timePort,
      notifications,
      isActive: () => false,
      cutoverId: 'MobileGoalCutover_unauthorized',
      readSyncedCutover: async () => cutoverAt,
      consumption,
    });
    expect(await inactive.sweep(due)).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
    expect(consumption.write).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT id FROM goal_local_reminder_cutovers')).toEqual([]);
    expect(await db.getAll('SELECT id FROM goal_local_reminder_plans')).toEqual([]);

    const noCutover = createGoalLocalReminderFromMobile(db, {
      identityId: owner,
      userTimeContextPort: timePort,
      notifications,
      isActive: () => true,
      cutoverId: 'MobileGoalCutover_missing',
      readSyncedCutover: async () => null,
      consumption,
    });
    expect(await noCutover.sweep(due)).toBeNull();
    expect(enqueue).not.toHaveBeenCalled();
    expect(consumption.write).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT id FROM goal_local_reminder_cutovers')).toEqual([]);
    expect(await db.getAll('SELECT id FROM goal_local_reminder_plans')).toEqual([]);
  });

  it('uses injected policy and consumes only valid plans for the specified identity', async () => {
    const owner = `IdentityId_${randomUUID()}`;
    const otherOwner = `IdentityId_${randomUUID()}`;
    const due = cutoverAt + 3_600_000;
    const ownerGoalId = await seedGoalWithReminder(owner, [cutoverAt - 1, due], 'Owner goal');
    await seedGoalWithReminder(otherOwner, [due], 'Other goal');
    const cutoverId = `MobileGoalCutover_${owner}`;
    let boundary: number | null = cutoverAt;
    const consumed = new Set<string>();
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const create = () =>
      createGoalLocalReminderFromMobile(db, {
        identityId: owner,
        userTimeContextPort: timePort,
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

    expect(await create().sweep(cutoverAt)).toBe(due);
    expect(await db.getAll('SELECT id, cutover_at FROM goal_local_reminder_cutovers')).toEqual([
      { id: cutoverId, cutover_at: cutoverAt },
    ]);
    expect(await create().sweep(due)).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = enqueue.mock.calls[0]![0];
    expect(input.envelope.identityId).toBe(owner);
    expect(input.envelope.relatedEntity).toEqual({ type: 'Goal', id: ownerGoalId });
    expect(consumed.size).toBe(1);
    expect(await db.getAll('SELECT id FROM goal_reminder_consumptions')).toEqual([]);
    expect(
      await db.getAll(
        'SELECT DISTINCT plan_id FROM goal_local_reminder_plans WHERE identity_id = ?',
        [owner],
      ),
    ).toEqual([{ plan_id: ownerGoalId }]);
    expect(await create().allowsNotification(owner, input.envelope.idempotencyKey)).toBe(true);
    expect(await create().allowsNotification(otherOwner, input.envelope.idempotencyKey)).toBe(
      false,
    );

    boundary = cutoverAt + 1_000;
    expect(await create().sweep(due + 1_000)).toBeNull();
    expect(await db.getAll('SELECT id, cutover_at FROM goal_local_reminder_cutovers')).toEqual([
      { id: cutoverId, cutover_at: cutoverAt },
    ]);
  });

  it('handles modification, deletion, replay, and transaction rollback with injected policy', async () => {
    const owner = `IdentityId_${randomUUID()}`;
    const oldDue = cutoverAt + 3_600_000;
    const newDue = cutoverAt + 7_200_000;
    const goalId = await seedGoalWithReminder(owner, [oldDue]);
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
    const revoke = vi.fn<DesktopLocalNotificationPort['revoke']>().mockResolvedValue('goal-fact');
    const onWithdrawn = vi.fn();
    const cutoverId = `MobileGoalCutover_lifecycle_${owner}`;
    const driver = () =>
      createGoalLocalReminderFromMobile(db, {
        identityId: owner,
        userTimeContextPort: timePort,
        notifications: { enqueueNotificationRequested: enqueue, revoke },
        isActive: () => true,
        onWithdrawn,
        cutoverId,
        readSyncedCutover: async () => cutoverAt,
        consumption: {
          has: async (_tx, key) => consumed.has(key),
          write: async (_tx, intent) => {
            if (failConsumption) throw new Error('injected consumption failure');
            consumed.add(intent.key);
          },
        },
      });

    // Transaction rollback: failing consumption.write reverts outbox, plan, and cutover writes.
    await expect(driver().sweep(oldDue)).rejects.toThrow('injected consumption failure');
    expect(await db.getAll('SELECT id FROM routine_local_notification_requested_outbox')).toEqual(
      [],
    );
    expect(await db.getAll('SELECT id FROM goal_local_reminder_plans')).toEqual([]);
    expect(await db.getAll('SELECT id FROM goal_local_reminder_cutovers')).toEqual([]);
    expect(consumed.size).toBe(0);

    // Modification: reschedule trigger before old due fires.
    failConsumption = false;
    enqueue.mockClear();
    expect(await driver().sweep(cutoverAt)).toBe(oldDue);
    await db.execute('UPDATE goals SET reminder_config = ?, version = 2 WHERE id = ?', [
      JSON.stringify({
        enabled: true,
        triggers: [{ value: newDue, type: 'AbsoluteAt', enabled: true }],
      }),
      goalId,
    ]);
    expect(await driver().sweep(oldDue)).toBe(newDue);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.getAll('SELECT state FROM goal_local_reminder_plans ORDER BY state')).toEqual([
      { state: 'pending' },
      { state: 'revoked' },
    ]);

    // Replay: fire once; wall-clock rollback and repeated sweeps stay idempotent.
    await driver().sweep(newDue);
    await driver().sweep(cutoverAt);
    await driver().sweep(newDue + 1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const activeKey = enqueue.mock.calls[0]![0].envelope.idempotencyKey;
    expect(await driver().allowsNotification(owner, activeKey)).toBe(true);

    // Deletion: soft-delete goal -> allowsNotification turns false, sweep revokes & withdraws.
    await db.execute('UPDATE goals SET deleted_at = ? WHERE id = ?', [
      new Date(newDue + 2).toISOString(),
      goalId,
    ]);
    expect(await driver().allowsNotification(owner, activeKey)).toBe(false);
    await driver().sweep(newDue + 2);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(onWithdrawn).toHaveBeenCalledWith('goal-fact');

    // Replay after local ledger loss: restoring entity + wiping ledger still skips consumed key.
    await db.execute('UPDATE goals SET deleted_at = NULL WHERE id = ?', [goalId]);
    await db.execute('DELETE FROM goal_local_reminder_plans');
    await db.execute('DELETE FROM goal_local_reminder_cutovers');
    await driver().sweep(newDue + 3);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('preserves desktop default policy and canonical keys when no overrides are supplied', async () => {
    const owner = `IdentityId_${randomUUID()}`;
    const due = cutoverAt + 3_600_000;
    await seedGoalWithReminder(owner, [due]);
    await db.execute(
      "INSERT INTO notification_desktop_cutovers (id, protocol_version, watermark, mode, goal_reminder_cutover_at, goal_reminders_local) VALUES (?, 1, 0, 'desktop-local', ?, 1)",
      [owner, new Date(cutoverAt).toISOString()],
    );
    const enqueue = vi.fn<DesktopLocalNotificationPort['enqueueNotificationRequested']>();
    const driver = createGoalLocalReminderPowerSync(db, {
      identityId: owner,
      userTimeContextPort: timePort,
      notifications: { enqueueNotificationRequested: enqueue, revoke: vi.fn() },
      isActive: () => true,
    });

    expect(await driver.sweep(cutoverAt)).toBe(due);
    expect(await db.getAll('SELECT id, cutover_at FROM goal_local_reminder_cutovers')).toEqual([
      { id: derivePrefixedId('GoalLocalReminderCutover', [owner]), cutover_at: cutoverAt },
    ]);
    expect(await driver.sweep(due)).toBeNull();
    expect(enqueue).toHaveBeenCalledTimes(1);
    const input = enqueue.mock.calls[0]![0];
    const parsedKey = parseIdempotencyKeyString(input.envelope.idempotencyKey);
    expect(parsedKey?.identityId).toBe(owner);
    expect(parsedKey?.source).toBe(GOAL_REMINDER_NOTIFICATION_SOURCE);
    expect(parsedKey?.occurrenceKey.startsWith('GoalReminder_')).toBe(true);
    expect(input.envelope.suggestedChannels).toEqual(['InApp', 'Desktop']);
    expect(await db.getAll('SELECT id FROM goal_reminder_consumptions')).toEqual([
      { id: input.envelope.occurrenceKey },
    ]);
  });
});
