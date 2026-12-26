import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { INotificationPreferenceRepository } from '@memoflow/notification/mobile';
import { derivePrefixedId } from '@memoflow/utils/shared';
import type { MobileNotificationHost } from '../notifications/delivery';
import {
  isValidNotificationIdentifier,
  type ScheduledNotificationBatch,
} from '../notifications/native';

type Deadline = { routineId: string; at: number };
type Plan = { kind: 'task' | 'goal' | 'routine' | 'schedule'; id: string; at: number };

const labels = { task: '任务提醒', goal: '目标提醒', routine: '例行提醒', schedule: '日程开始' };

/** Native alarms are presentations only. The foreground sweep owns the durable facts. */
export function createBackgroundReminders(options: {
  db: IElectronDatabase;
  host: MobileNotificationHost;
  preferences: INotificationPreferenceRepository;
  identity: string;
  database: string;
  owned: () => boolean;
  now: () => number;
}) {
  const { host, db, identity } = options;
  // The database name includes server, profile and account. No raw guest id crosses the bridge.
  const identityId = derivePrefixedId('ReminderScope', [options.database]);
  let generation = 0;
  let tail = Promise.resolve(true);
  let changes = Promise.resolve(false);
  let routines: readonly Deadline[] = [];
  const replace = (reminders: ScheduledNotificationBatch['reminders']) => {
    if (!host.bridge?.replaceScheduled) throw new Error('Native scheduling unavailable');
    return host.bridge.replaceScheduled({ identityId, reminders });
  };

  const key = 'memoflow.schedule.alarms.' + identityId;
  const selected = new Set<string>();
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') selected.add(id);
  } catch {
    /* Missing or invalid preferences leave reminders off. */
  }
  let background = false;
  let scheduled = new Set<string>();
  async function readPlans(deadlines: readonly Deadline[]) {
    if (!(await host.permissionController.check()).deliveryEnabled) return [];
    const preference = await options.preferences.findByIdentityId(identity);
    if (preference?.getGlobalChannel('Desktop') === false) return [];
    const now = options.now();
    const rows = background
      ? await db.getAll<Plan>(
          `SELECT 'task' AS kind, id, due_at AS at FROM task_local_reminder_plans
         WHERE identity_id = ? AND state = 'pending' AND due_at > ?
       UNION ALL SELECT 'goal' AS kind, id, due_at AS at FROM goal_local_reminder_plans
         WHERE identity_id = ? AND state = 'pending' AND due_at > ?
       ORDER BY at, id LIMIT 200`,
          [identity, now, identity, now],
        )
      : [];
    const plans: Plan[] = [
      ...rows,
      ...deadlines.map(({ routineId, at }) => ({ kind: 'routine' as const, id: routineId, at })),
    ];
    if (selected.size) {
      const ids = [...selected];
      const entries = await db.getAll<{ id: string; timed_start: string }>(
        `SELECT id, timed_start FROM schedules WHERE identity_id = ? AND range_kind = 'Timed'
          AND id IN (${ids.map(() => '?').join(',')})`,
        [identity, ...ids],
      );
      for (const row of entries)
        plans.push({ kind: 'schedule', id: row.id, at: Date.parse(row.timed_start) });
    }
    return plans
      .filter(
        ({ kind, at }) =>
          Number.isSafeInteger(at) &&
          at > now &&
          !preference?.quietHours?.isActiveAt(new Date(at)) &&
          preference?.getWorkflowChannelOverride(`${kind}.general`, 'Desktop') !== false &&
          preference?.getWorkflowChannelOverride(
            kind === 'routine' ? 'routine.intervention' : `${kind}.reminder`,
            'Desktop',
          ) !== false,
      )
      .sort((a, b) => a.at - b.at)
      .slice(0, 200)
      .map(({ kind, id, at }) => ({
        businessId: derivePrefixedId('Reminder', [kind, id]),
        title: 'MemoFlow',
        body: labels[kind],
        at,
      }));
  }

  function update(next: boolean) {
    background = next;
    // Stopping the foreground worker can emit an empty registration set while
    // the permission check is in flight. Capture the last active plan first.
    const deadlines = next ? routines : [];
    const version = ++generation;
    tail = tail
      .then(async () => {
        if (version !== generation) return false;
        const items =
          (background || selected.size) && options.owned() ? await readPlans(deadlines) : [];
        if (version !== generation) return false;
        const batch = options.owned() ? items : [];
        await replace(batch);
        scheduled = new Set(batch.map((item) => item.businessId));
        return version === generation;
      })
      .catch(async () => {
        // Never retain a previous account's plan after an unsuccessful refresh.
        scheduled.clear();
        try {
          await replace([]);
        } catch {
          /* Native bridge may already be detached. */
        }
        console.warn('[mobile-reminders] unable to update Android alarms');
        return false;
      });
    return tail;
  }

  const unsubscribe = host.bridge?.subscribe((payload) => {
    if (payload.identityId === identityId && options.owned()) {
      host.presentation.handleNativeClick({ ...payload, identityId: identity });
    }
  });
  return {
    schedule: {
      enabled: (id: string) => selected.has(id),
      setEnabled(id: string, enabled: boolean) {
        changes = changes
          .then(async () => {
            if (!options.owned() || !id || !host.bridge?.replaceScheduled) return false;
            const previous = selected.has(id);
            if (enabled && !previous && selected.size >= 200) {
              const ids = [...selected];
              const entries = await db.getAll<{ id: string; timed_start: string }>(
                `SELECT id, timed_start FROM schedules WHERE identity_id = ? AND range_kind = 'Timed'
                AND id IN (${ids.map(() => '?').join(',')})`,
                [identity, ...ids],
              );
              if (!options.owned()) return false;
              const future = new Set(
                entries
                  .filter((row) => Date.parse(row.timed_start) > options.now())
                  .map((row) => row.id),
              );
              for (const old of ids) if (!future.has(old)) selected.delete(old);
              if (selected.size >= 200) return false;
            }
            const set = (value: boolean) => (value ? selected.add(id) : selected.delete(id));
            set(enabled);
            try {
              const applied = await update(background);
              if (
                applied &&
                options.owned() &&
                scheduled.has(derivePrefixedId('Reminder', ['schedule', id])) === enabled
              ) {
                localStorage.setItem(key, JSON.stringify([...selected]));
                return true;
              }
            } catch {
              // Restore the last durable selection if storage is unavailable.
            }
            set(previous);
            await update(background);
            return false;
          })
          .catch(() => false);
        return changes;
      },
    },
    setRoutines(items: readonly Deadline[]) {
      if (!background) routines = items;
    },
    update,
    async dispose() {
      unsubscribe?.();
      await update(false);
      // replaceScheduled only retracts pending alarms. Also clear delivered cards.
      const scopes = isValidNotificationIdentifier(identity)
        ? [identityId, identity]
        : [identityId];
      await Promise.allSettled(
        scopes.map((scope) => host.bridge?.cancelAllForIdentity({ identityId: scope })),
      );
    },
  };
}
